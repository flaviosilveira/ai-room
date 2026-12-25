import { pickPrompt, promptMenu, promptMessage, PROMPTS } from "./prompts.js";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { IfNoAnswer } from "./store.js";
import readline from "node:readline";
import { spawnSync } from "node:child_process";
import {
  INSTALL_HINT,
  agentPane,
  attachWorkspace,
  listTaggedPanes,
  canAttach,
  detachWorkspace,
  detectMultiplexer,
  focusPane,
  insideWorkspaceServer,
  liveSessions,
  mux,
  paneStates,
  reloadTmuxConfig,
  STATUS_TAG,
  keepHumanPane,
  openAskPopup,
  showQuestionRow,
  KB_TAG,
  MANDATE_TAG,
  sessionExists,
  sessionName,
  setPaneVisible,
  typeIntoPane,
  toggleFilesTab,
  openInEditorPane,
  workspaceName,
} from "./session.js";
import { closeRoom, editorCommand, harnessFor } from "./invite.js";
import { LiveTracker, renderLive } from "./live.js";
import { STATUS_STALE_MS } from "./wait.js";
import {
  DISABLE_BRACKETED_PASTE,
  ENABLE_BRACKETED_PASTE,
  createPasteStream,
  normalizePaste,
} from "./paste.js";
import { formatBytes } from "./attachments.js";
import { pastedFilePath, readAttachableFile, readClipboard } from "./clipboard.js";
import { discoverSkills, renderSkills, skillLine, skillVisibleTo } from "./skills.js";
import type { Skill } from "./skills.js";
import type { MultiplexerDriver } from "./session.js";
import type { AttachmentInfo, MessageInfo, ParticipantView } from "./types.js";

const C = {
  reset: "\x1b[0m",
  dim: "\x1b[2m",
  bold: "\x1b[1m",
  human: "\x1b[36m",
  agent: "\x1b[32m",
  system: "\x1b[35m",
  warn: "\x1b[33m",
  alert: "\x1b[31m",
};

const STATUS_COLOR: Record<string, string> = {
  working: C.agent,
  idle: C.dim,
  waiting: C.dim,
  blocked: C.warn,
  approval_required: C.alert,
  done: C.dim,
};

function stamp(ms: number): string {
  return new Date(ms).toTimeString().slice(0, 8);
}

/**
 * Prints above the prompt line without mangling what the user is mid-way
 * through typing: clear the line, write, then let readline repaint.
 */
function emit(rl: readline.Interface, line: string): void {
  // The draft may wrap over several rows. getCursorPos() knows how many; the
  // rows readline itself remembers (prevRows) go stale while the human types at
  // the end of the line, and its redraw then climbs over the line just printed.
  // So the draft is erased here, and readline is told it now starts from row 0.
  const { rows } = rl.getCursorPos();
  if (rows) readline.moveCursor(process.stdout, 0, -rows);
  readline.cursorTo(process.stdout, 0);
  readline.clearScreenDown(process.stdout);
  process.stdout.write(`${line}\n`);
  // ponytail: internal readline field; if Node renames it, the redraw can leave a stale row again
  (rl as unknown as { prevRows: number }).prevRows = 0;
  rl.prompt(true);
}

export function attachmentChip(a: Pick<AttachmentInfo, "name" | "mime" | "bytes">): string {
  const kind = a.mime.startsWith("image/") ? "img" : a.mime === "application/pdf" ? "pdf" : "file";
  return `[${kind} ${a.name} ${formatBytes(a.bytes)}]`;
}

function renderMessage(m: MessageInfo): string {
  const color = m.origin === "human" ? C.human : m.origin === "system" ? C.system : C.agent;
  const who = (m.origin === "human" ? `${m.agent} (you)` : m.agent) + (m.to?.length ? ` → ${m.to.join(", ")}` : "");
  const chips = m.attachments?.length ? ` ${C.warn}${m.attachments.map(attachmentChip).join(" ")}${C.reset}` : "";
  return `${C.dim}${stamp(m.createdAt)}${C.reset} ${color}${C.bold}${who}${C.reset}  ${m.content}${chips}`;
}

function age(ms: number): string {
  const seconds = Math.max(0, Math.round(ms / 1000));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.round(seconds / 60);
  return minutes < 60 ? `${minutes}m` : `${Math.round(minutes / 60)}h`;
}

/**
 * What one participant looks like when the monitor only claims what the server
 * can see. `status` is the agent's own last word about itself, so it is shown
 * as current only while there is evidence behind it: a live room_wait, or a
 * recent update. A stale "waiting" — the status of an agent whose wait the host
 * moved to the background minutes ago — is marked, not repeated as fact.
 */
export function renderParticipant(
  p: ParticipantView,
  now = Date.now(),
  staleMs = STATUS_STALE_MS
): string {
  const since = now - p.statusUpdatedAt;
  const unread = p.unread > 0 ? ` unread:${p.unread}${p.unreadLate ? " NOT READING" : ""}` : "";
  const paint = (label: string, color: string) =>
    `${color}${p.agent}:${label}${C.reset}${unread ? `${C.warn}${unread}${C.reset}` : ""}`;

  // Observed by the server, in order of how much evidence there is.
  if (!p.active) return paint(p.status === "done" ? "finished" : "offline", C.dim);
  if (p.wakeError) return paint(`wake_failed`, C.alert);
  if (p.status === "idle" && p.wake) {
    // Idle is a fact the agent declared AND backed with a way to be resumed:
    // no model is running, and the room can reach it.
    return paint(unread ? "idle(waking)" : "idle", C.dim);
  }
  if (p.waitActive) return paint("wait(live)", C.dim);
  if (p.status === "approval_required") return paint("blocked(approval)", C.alert);
  if (p.status === "blocked") {
    return paint(p.statusDetail ? `blocked (${p.statusDetail})` : "blocked", C.warn);
  }
  if (p.status === "waiting") return paint(`waiting?${age(since)}`, C.warn);
  const stale = since > staleMs;
  const detail = p.statusDetail ? ` (${p.statusDetail})` : "";
  return paint(`${p.status}${stale ? `·${age(since)}` : ""}${detail}`, STATUS_COLOR[p.status] ?? C.dim);
}

/** The agents only: the human's own status is noise on its own screen. */
export function statusParts(participants: ParticipantView[]): string[] {
  return participants
    .filter((p) => p.agent !== "human" && (p.active || p.status === "approval_required"))
    .map((p) => renderParticipant(p));
}

const ANSI_TO_TMUX: Record<string, string> = {
  [C.reset]: "#[default]",
  [C.dim]: "#[dim]",
  [C.bold]: "#[bold]",
  [C.human]: "#[fg=cyan]",
  [C.agent]: "#[fg=green]",
  [C.system]: "#[fg=magenta]",
  [C.warn]: "#[fg=yellow]",
  [C.alert]: "#[fg=red]",
};

/** Terminal colours as tmux styles, and "#" escaped so tmux does not read it as a format. */
export function toTmuxStyle(text: string): string {
  return text.replace(/#/g, "##").replace(/\x1b\[[0-9;]*m/g, (code) => ANSI_TO_TMUX[code] ?? "");
}

function renderStatus(participants: ParticipantView[]): string {
  const parts = participants
    .filter((p) => p.active || p.status === "approval_required")
    .map((p) => renderParticipant(p));
  return `${C.dim}${stamp(Date.now())} —${C.reset} ${parts.join("  ") || `${C.dim}room is empty${C.reset}`}`;
}

const ATTENTION_DELAY_MS = 20_000;

/** Agents whose status means a human has to go look at them. */
function needsAttention(participants: ParticipantView[]): ParticipantView[] {
  return participants.filter(
    (p) => p.status === "approval_required" || p.status === "blocked" || p.unreadLate
  );
}

const attentionKey = (p: ParticipantView) => `${p.agent}:${p.unreadLate ? "not reading" : p.status}`;

/** Leaves out what the console already said, until that agent recovers and gets stuck again. */
export function newAttention(stuck: ParticipantView[], announced: Set<string>): ParticipantView[] {
  const current = new Set(stuck.map(attentionKey));
  for (const key of announced) if (!current.has(key)) announced.delete(key);
  return stuck.filter((p) => !announced.has(attentionKey(p)));
}

/** The workspace's own tmux server binds all of these; screen keeps its default. */
export const DETACH_KEYS = "F12 · Ctrl-b d (tmux) · Ctrl-a d (screen)";

export const HELP = `
${C.bold}Commands${C.reset}
  ${C.bold}/attach <agent>${C.reset}    focus the agent's pane (back with ${DETACH_KEYS})
  ${C.bold}/agents${C.reset}            list the room's live panes and sessions
  ${C.bold}/all${C.reset}               with a lead, toggle between only the lead and every agent
  ${C.bold}/who${C.reset}               participants: idle/working/wait(live) and unread
  ${C.bold}/panes${C.reset}             workspace panes and which are visible (files is tab 1: Ctrl-b t)
  ${C.bold}/hide <pane>${C.reset}       hide a pane (an agent or files) without stopping it
  ${C.bold}/show <pane>${C.reset}       show a hidden pane again
  ${C.bold}/remove <agent>${C.reset}    take an agent out (e.g. it hit its limit); the rest keep working
  ${C.bold}/add <agent> [role]${C.reset} bring an agent in, new or back
  ${C.bold}/fresh <agent>${C.reset}     empty an idle agent's context to save tokens; it rejoins and reads the room's summary
  ${C.bold}/approve${C.reset}           apply the lead's proposed change to the team and launch who joins
  ${C.bold}/allow [n…|all]${C.reset}    list what agents were stopped from doing; allow those requests once
  ${C.bold}/deny <n…|all>${C.reset}     refuse them
  ${C.bold}/mandate [off]${C.reset}      the room goes to the end and merges its own PRs, asking only for other production changes, secrets and pushes to main; a yes to the plan turns it on too
  ${C.bold}/prompt${C.reset}            a menu of good ways to ask: find a plan's problems, compare options, get what matters from a text…
  ${C.bold}/skills [filter]${C.reset}    project, user and plugin skills (Tab completes after /)
  ${C.bold}/<skill> @agent text${C.reset}  ask an agent to run a skill (no @: ask the room)
  ${C.bold}/detach${C.reset}            detach from the workspace (agents and room keep running)
  ${C.bold}/close yes${C.reset}         close the room's panes and sessions (history and charter stay)
  ${C.bold}/paste${C.reset}             paste the clipboard: image, copied file or text (same as Ctrl+V or Alt+V)
  ${C.bold}/file <path>${C.reset}       attach a file (image, pdf or text)
  ${C.bold}/open${C.reset} [n|path]     open a file an agent mentioned in the files tab's editor
  ${C.bold}/show${C.reset}              list what is pasted and attached in the draft
  ${C.bold}/kb${C.reset}                the room's knowledge base and updates waiting; /kb <n>, /kb approve|reject <n>, /kb all, /kb reject all, /kb use <name>
  ${C.bold}/usage [days]${C.reset}      tokens each agent of this room spent (Claude, Codex; plan window for Codex)
  ${C.bold}/clear${C.reset}             clear the screen (the room's history and the draft stay)
  ${C.bold}/reload${C.reset}            restart this console with the ai-room now on disk
  ${C.bold}/help${C.reset}              this help

Any other line goes to the room as your message. With a lead, it wakes the lead
alone; start it with @codex (or @codex @agy) for someone else, @all for everyone.
`;

/**
 * What the human is about to send. Typing and Enter behave exactly as before;
 * a paste lands here instead of being chopped into one message per line, so
 * what leaves the console is one message with its line breaks intact.
 */
export const CONSOLE_COMMANDS = [
  "attach", "agents", "all", "who", "panes", "hide", "show", "remove", "add", "fresh", "approve", "allow", "deny", "mandate", "prompt", "skills", "reload",
  "detach", "close", "paste", "file", "open", "clear", "usage", "kb", "help",
];

/**
 * Tab after "/" completes console commands and skill names. Only the command
 * word is completed; the rest of the line is the human's.
 */
export function completeSlash(line: string, skills: readonly Pick<Skill, "name">[]): [string[], string] {
  if (!line.startsWith("/") || /\s/.test(line)) return [[], line];
  const words = [...new Set([...CONSOLE_COMMANDS, ...skills.map((skill) => skill.name)])].map((word) => `/${word}`);
  const hits = words.filter((word) => word.startsWith(line));
  return [hits.length ? hits : words, line];
}

type DraftItem = { kind: "paste"; text: string } | { kind: "file"; attachment: AttachmentInfo };

/** "[Pasted #2: 480 lines]", "[Image #1]", "[File #3: log.txt]": one per paste or attachment. */
const TOKEN = /\[(?:Pasted|Image|File|PDF) #(\d+)(?:: [^\]]*)?\]/g;

/**
 * What the human is about to send. A paste or an attachment enters the line
 * as a token where the cursor is, as in Claude Code and Codex, so the human
 * writes around it; Enter puts each paste's text back in its place and sends
 * the attachments along. An item whose token was deleted from the line is not
 * sent.
 */
export class Composer {
  private readonly items = new Map<number, DraftItem>();
  private next = 1;

  /** The token that stands for a paste in the line. */
  stage(paste: string): string {
    // A paste usually ends with the newline that closed its last line.
    const text = paste.replace(/\n+$/, "");
    const id = this.next++;
    this.items.set(id, { kind: "paste", text });
    return this.tokenOf(id)!;
  }

  attach(attachment: AttachmentInfo): string {
    const id = this.next++;
    this.items.set(id, { kind: "file", attachment });
    return this.tokenOf(id)!;
  }

  tokenOf(id: number): string | null {
    const item = this.items.get(id);
    if (!item) return null;
    if (item.kind === "paste") {
      const lines = item.text.split("\n").length;
      return lines > 1 ? `[Pasted #${id}: ${lines} lines]` : `[Pasted #${id}: ${item.text.length} chars]`;
    }
    const { mime, name } = item.attachment;
    if (mime.startsWith("image/")) return `[Image #${id}]`;
    return mime === "application/pdf" ? `[PDF #${id}: ${name}]` : `[File #${id}: ${name}]`;
  }

  get empty(): boolean {
    return this.items.size === 0;
  }

  /** How many characters Backspace should remove: a whole token when one ends at the cursor. */
  backspaceWidth(beforeCursor: string): number {
    for (const id of this.items.keys()) {
      const token = this.tokenOf(id)!;
      if (beforeCursor.endsWith(token)) return token.length;
    }
    return 1;
  }

  list(): string[] {
    return [...this.items.entries()].map(([id, item]) =>
      item.kind === "paste" ? `${this.tokenOf(id)}  ${item.text.split("\n")[0].slice(0, 60)}` : `${this.tokenOf(id)}  ${formatBytes(item.attachment.bytes)}`
    );
  }

  clear(): void {
    this.items.clear();
  }

  /** The line as the message Enter sends: pastes in place, attachments along. */
  takeAll(line: string): { message: string; attachmentIds: string[] } {
    const attachmentIds: string[] = [];
    const message = line
      .replace(TOKEN, (token, idText: string) => {
        const id = Number(idText);
        const item = this.items.get(id);
        if (!item || this.tokenOf(id) !== token) return token;
        if (item.kind === "paste") return item.text.includes("\n") ? `\n${item.text}\n` : item.text;
        attachmentIds.push(item.attachment.id);
        return `[${item.attachment.mime.startsWith("image/") ? "image" : "file"}: ${item.attachment.name}]`;
      })
      .replace(/[ \t]+\n/g, "\n")
      .replace(/\n[ \t]+/g, "\n")
      .trim();
    this.clear();
    return { message, attachmentIds };
  }
}

/**
 * Pastes, Ctrl+V and dropped files enter the line as tokens; uploads start at
 * once, so a bad file is refused while the human is still composing.
 */
export function draftAttachments(
  rl: { write(data: string): void },
  composer: Composer,
  pasteStream: NodeJS.EventEmitter | null,
  { baseUrl, room, warn }: { baseUrl: string; room: string; warn: (text: string) => void }
) {
  const upload = async (bytes: Buffer, name: string) => {
    try {
      const response = await fetch(
        `${baseUrl}/attachments?room=${encodeURIComponent(room)}&name=${encodeURIComponent(name)}`,
        { method: "POST", headers: { "Content-Type": "application/octet-stream" }, body: new Uint8Array(bytes) }
      );
      const body = (await response.json().catch(() => ({}))) as { attachment?: AttachmentInfo; error?: string };
      if (!response.ok || !body.attachment) {
        warn(`${C.warn}attachment refused: ${body.error ?? response.status}${C.reset}`);
        return;
      }
      rl.write(composer.attach(body.attachment));
    } catch (error) {
      warn(`${C.warn}server unreachable: ${error instanceof Error ? error.message : error}${C.reset}`);
    }
  };

  const attachFile = (file: string) => {
    try {
      const { bytes, name } = readAttachableFile(file);
      void upload(bytes, name);
    } catch (error) {
      warn(`${C.warn}could not attach: ${error instanceof Error ? error.message : error}${C.reset}`);
    }
  };

  // A token enters the line where the cursor is; Backspace takes it out whole.
  const stagePaste = (paste: string) => rl.write(composer.stage(paste));

  // Ctrl+V pastes whatever the clipboard holds: an image or a copied file
  // becomes an attachment, text lands in the draft like any paste.
  const attachClipboard = () => {
    const clip = readClipboard();
    if (clip.kind === "image") void upload(clip.bytes, clip.name);
    else if (clip.kind === "file") attachFile(clip.path);
    else if (clip.kind === "text") {
      if (clip.text.trim()) stagePaste(normalizePaste(clip.text));
    } else warn(`${C.dim}${clip.reason}${C.reset}`);
  };

  pasteStream?.on("clipboard", attachClipboard);

  pasteStream?.on("paste", (paste: string) => {
    if (!paste.trim()) return;
    const dropped = pastedFilePath(paste);
    if (dropped) {
      attachFile(dropped);
      return;
    }
    stagePaste(paste);
  });

  return { attachFile, attachClipboard };
}

/** Each link once, in order, without the punctuation a sentence wraps it in. */
export function linksIn(text: string): string[] {
  const found = (text.match(/https?:\/\/[^\s<>"'`]+/g) ?? []).map((link) => link.replace(/[.,;:!?)\]]+$/, ""));
  return [...new Set(found)];
}

/** What is worth copying out of a message on its own: links, commands and code in backticks, paths. */
export function copyables(text: string): string[] {
  const found: string[] = [];
  for (const [, block] of text.matchAll(/```[^\n]*\n([\s\S]*?)```/g)) found.push(block.trimEnd());
  const outside = text.replace(/```[\s\S]*?```/g, " ");
  for (const [, span] of outside.matchAll(/`([^`\n]+)`/g)) {
    const piece = span.trim();
    if (/\s/.test(piece) || /^https?:\/\//.test(piece) || isPath(piece)) found.push(piece);
  }
  const prose = outside.replace(/`[^`\n]+`/g, " ");
  found.push(...linksIn(prose));
  for (const [raw] of prose.matchAll(/(?<![\w/:])(?:~|\.{0,2})\/[\w@.~-]+(?:\/[\w@.~-]*)*/g)) {
    const piece = raw.replace(/[.,;:]+$/, "");
    if (isPath(piece)) found.push(piece);
  }
  return [...new Set(found)];
}

/** A short name for a piece offered to copy, so the whole list fits on one line. */
export function copyLabel(piece: string): string {
  const github = piece.match(/^https:\/\/github\.com\/[^/]+\/([^/]+)\/(?:pull|issues)\/(\d+)/);
  if (github) return `${github[1]}#${github[2]}`;
  const lines = piece.split("\n");
  if (lines.length > 1) return `${clip(lines[0], 30)} (+${lines.length - 1} lines)`;
  if (isPath(piece) && piece.length > 32) return `…/${piece.split("/").filter(Boolean).slice(-2).join("/")}`;
  return clip(piece.replace(/^https?:\/\/(www\.)?/, ""), 40);
}

function clip(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

function isPath(text: string): boolean {
  return /^~\/\S/.test(text) || /^\.{0,2}\/[^/\s]+\/\S/.test(text);
}

/** Files a message names that exist, relative to the room's directory: what /open offers. */
export function mentionedFiles(text: string, cwd: string, home = os.homedir()): string[] {
  const found = new Set<string>();
  for (const [raw] of text.matchAll(/[\w@~./-]*[\w@~-][/.][\w@./-]*\w/g)) {
    if (!raw.includes("/") && !/\.\w{1,8}$/.test(raw)) continue;
    const file = raw.startsWith("~/") ? path.join(home, raw.slice(2)) : path.resolve(cwd, raw);
    try {
      if (fs.statSync(file).isFile()) found.add(file);
    } catch {
      /* not a file */
    }
  }
  return [...found];
}

const CONFIRMATIONS = new Set(["sim", "yes", "y", "s", "--confirm", "confirmar"]);

/** What the room does with a question the human leaves alone. */
export function withoutYou({ ifNoAnswer, goesAt }: { ifNoAnswer?: IfNoAnswer | null; goesAt?: number }): string {
  if (ifNoAnswer === "go" && goesAt) {
    return `goes ahead at ${new Date(goesAt).toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" })}`;
  }
  return ifNoAnswer === "plan" ? "the plan, waits for your yes" : "waits for your ok";
}

/** Whether a waiting question's reminder fell due after `since`, so each one rings once. */
export const bellDue = (questions: { remindAt?: number }[], since: number, now: number): boolean =>
  questions.some(({ remindAt }) => remindAt !== undefined && remindAt > since && remindAt <= now);

/** /allow and /deny, shared by the console and the questions popup. */
export async function answerApprovals(room: string, cmd: "allow" | "deny", args: string[]): Promise<{ text: string; decided: number[] }> {
  const [approvals, dbModule] = await Promise.all([import("./approvals.js"), import("./db/index.js")]);
  const db = dbModule.openDb();
  try {
    // A bare /allow only lists: approving has to name the requests, or say all.
    const pending = approvals.pendingApprovals(db, room);
    const everything = args[0]?.toLowerCase() === "all";
    // All at once is fine for the lead's kind; the human's kind is shown and confirmed first.
    if (everything && cmd === "allow" && pending.some((a) => a.tier === "human") && !CONFIRMATIONS.has((args[1] ?? "").toLowerCase())) {
      return {
        decided: [],
        text:
          `${C.warn}these include production, secrets or data leaving the machine:${C.reset}\n` +
          pending.filter((a) => a.tier === "human").map((a) => `  #${a.id} ${a.agent}: ${a.action.slice(0, 160)}`).join("\n") +
          `\n${C.dim}confirm with${C.reset} ${C.bold}/allow all yes${C.reset}${C.dim}, or answer them one by one${C.reset}`,
      };
    }
    const ids = everything ? pending.map((a) => a.id) : args.map((word) => Number(word.replace(/^#/, "")));
    if (everything && !ids.length) return { decided: [], text: `${C.dim}nothing waiting for your approval.${C.reset}` };
    if (!ids.length || ids.some((id) => !Number.isInteger(id))) {
      const line = (a: (typeof pending)[number]) =>
        `  #${a.id} ${a.agent}: ${a.action.length > 160 ? `${a.action.slice(0, 160)}…` : a.action}` +
        `${a.reason ? ` ${C.dim}(${a.reason})${C.reset}` : ""}${a.tier === "lead" ? ` ${C.dim}[the lead may answer]${C.reset}` : ""}`;
      return {
        decided: [],
        text: pending.length
          ? `${C.dim}waiting:${C.reset}\n${pending.map(line).join("\n")}\n${C.dim}/allow <n> [n…] · /allow all · /deny <n> [n…] · /deny all${C.reset}`
          : `${C.dim}nothing waiting for your approval.${C.reset}`,
      };
    }
    const lines: string[] = [];
    const decided: number[] = [];
    for (const id of ids) {
      const result = approvals.decideApproval(db, room, id, cmd === "allow");
      if (result.ok) decided.push(id);
      lines.push(
        result.ok
          ? `${C.dim}${cmd === "allow" ? "allowed once" : "denied"}: #${id} ${result.approval.agent}: ${result.approval.action}${C.reset}`
          : `${C.warn}${result.error}${C.reset}`
      );
    }
    return { text: lines.join("\n"), decided };
  } finally {
    db.close();
  }
}

export function closeConfirmed(args: string[]): boolean {
  return args.some((arg) => CONFIRMATIONS.has(arg.toLowerCase()));
}

export type ConsoleCloseResult =
  | { status: "needs-confirmation" }
  | { status: "closed"; sessions: string[] }
  | { status: "nothing" };

/**
 * `/close` is destructive for the processes, so it asks first. The lifecycle
 * itself stays in closeRoom(): the console must not grow a second, divergent
 * idea of what a room owns.
 */
export function closeFromConsole(
  room: string,
  options: { confirmed: boolean; driver?: MultiplexerDriver | null }
): ConsoleCloseResult {
  if (!options.confirmed) return { status: "needs-confirmation" };
  const closed = closeRoom(room, options.driver !== undefined ? { driver: options.driver } : {});
  return closed.length
    ? { status: "closed", sessions: closed.map((entry) => entry.session) }
    : { status: "nothing" };
}

export type AttachTarget =
  | { kind: "pane"; paneId: string; session: string }
  | { kind: "session"; session: string }
  | { kind: "missing" };

/**
 * Where an agent actually lives right now. In workspace mode it is a pane, not
 * a session: looking only for a per-agent session made /attach report every
 * agent the pane workspace launched as nonexistent. The per-agent session is
 * still the answer for `open --detached` and for screen.
 */
export function resolveAttachTarget(
  room: string,
  agent: string,
  driver: MultiplexerDriver
): AttachTarget {
  const workspace = workspaceName(room);
  if (driver.name === "tmux" && sessionExists(driver, workspace)) {
    const paneId = agentPane(driver, workspace, agent);
    if (paneId) return { kind: "pane", paneId, session: workspace };
  }
  const session = sessionName(room, agent);
  return liveSessions(driver).includes(session) ? { kind: "session", session } : { kind: "missing" };
}

export async function runConsole(
  room: string,
  options: { baseUrl: string; agent?: string }
): Promise<void> {
  const me = options.agent ?? "human";
  const driver = detectMultiplexer();

  // Pastes are pulled out of the stream before readline sees them: readline
  // drops the markers and splits on every newline, which turned one paste into
  // one message per line.
  const interactive = Boolean(process.stdin.isTTY);
  const composer = new Composer();
  // readline is created after the stream, so the width is looked up late.
  let backspaceWidth = () => 1;
  const pasteStream = interactive ? createPasteStream({ backspaceWidth: () => backspaceWidth() }) : null;
  if (pasteStream) {
    process.stdin.setRawMode?.(true);
    process.stdin.pipe(pasteStream);
    process.stdout.write(ENABLE_BRACKETED_PASTE);
  }

  // Inside the workspace the status lives on this pane's border instead of the
  // chat; the running tmux reloads the config that knows how to show it.
  const statusPane = process.env.TMUX_PANE && driver?.name === "tmux" && insideWorkspaceServer() ? process.env.TMUX_PANE : null;
  if (statusPane) {
    reloadTmuxConfig(driver!);
    keepHumanPane(driver!, statusPane);
  }

  // A console runs the code it started with; an upgrade on disk never reaches
  // it. It notices, says so once, and /reload restarts it in the same pane.
  const codeFile = fileURLToPath(import.meta.url);
  const codeTime = () => {
    try {
      return fs.statSync(codeFile).mtimeMs;
    } catch {
      return 0;
    }
  };
  const startedWith = codeTime();
  let staleNoticed = false;
  const staleTimer = setInterval(() => {
    if (staleNoticed || codeTime() <= startedWith) return;
    staleNoticed = true;
    emit(rl, `${C.warn}ai-room was upgraded; ${C.bold}/reload${C.reset}${C.warn} to run the new version in this console.${C.reset}`);
  }, 30_000);
  staleTimer.unref();

  // Read once: skills are files on disk, and /skills rescans when asked.
  let skills: Skill[] = [];
  const rescanSkills = () => {
    try {
      skills = discoverSkills();
    } catch {
      skills = [];
    }
    return skills;
  };
  rescanSkills();

  const rl = readline.createInterface({
    input: pasteStream ?? process.stdin,
    output: process.stdout,
    prompt: `${C.human}${me}>${C.reset} `,
    terminal: true,
    completer: (line: string) => completeSlash(line, skills),
  });
  backspaceWidth = () => composer.backspaceWidth(rl.line.slice(0, rl.cursor));
  // Ctrl+C clears the line as in a shell; this pane is always open.
  rl.on("SIGINT", () => {
    rl.write(null, { ctrl: true, name: "e" });
    rl.write(null, { ctrl: true, name: "u" });
  });


  const stopBracketedPaste = () => {
    if (pasteStream) process.stdout.write(DISABLE_BRACKETED_PASTE);
  };
  process.on("exit", stopBracketedPaste);

  console.log(`${C.bold}ai-room console${C.reset} — room ${C.bold}${room}${C.reset}`);
  console.log(
    `${C.dim}multiplexer: ${driver?.name ?? `none (${INSTALL_HINT})`} · /help for commands${C.reset}`
  );
  console.log(`${C.dim}detach: ${DETACH_KEYS} or /detach · close the room: Ctrl-b x or /close yes${C.reset}\n`);

  const workspace = workspaceName(room);

  // Hand the terminal over. readline is paused so the child owns the TTY, and
  // the console resumes exactly where it left off on detach.
  const handOver = (label: string, run: () => void) => {
    emit(rl, `${C.dim}attaching to ${label}…${C.reset}`);
    rl.pause();
    // The child owns the terminal while it runs, including its own paste mode.
    stopBracketedPaste();
    process.stdin.unpipe?.(pasteStream ?? undefined);
    process.stdin.setRawMode?.(false);
    run();
    if (pasteStream) {
      process.stdin.setRawMode?.(true);
      process.stdin.pipe(pasteStream);
      process.stdout.write(ENABLE_BRACKETED_PASTE);
    }
    emit(rl, `${C.dim}back in the console.${C.reset}`);
    rl.resume();
    rl.prompt(true);
  };

  const attach = (agent: string) => {
    if (!driver) {
      emit(rl, `${C.warn}No multiplexer. ${INSTALL_HINT}${C.reset}`);
      return;
    }

    const target = resolveAttachTarget(room, agent, driver);

    if (target.kind === "pane") {
      const focused = focusPane(driver, target.paneId);
      if (!focused.ok) {
        emit(rl, `${C.warn}could not focus ${agent}: ${focused.error}${C.reset}`);
        return;
      }
      if (insideWorkspaceServer()) {
        emit(rl, `${C.dim}focused ${agent}'s pane. back with ${DETACH_KEYS.split(" ·")[0]}.${C.reset}`);
        return;
      }
      if (!canAttach()) {
        emit(rl, `${C.dim}${agent}'s pane selected. attach with: tmux attach -t ${workspace}${C.reset}`);
        return;
      }
      handOver(agent, () => attachWorkspace(driver, workspace));
      return;
    }

    if (target.kind === "missing") {
      emit(rl, `${C.warn}No pane or session for "${agent}". /agents lists what is live.${C.reset}`);
      return;
    }
    const { session } = target;
    handOver(agent, () => {
      spawnSync(driver.bin(), [...driver.base(), ...(driver.name === "tmux" ? ["attach", "-t", session] : ["-r", session])], {
        stdio: "inherit",
      });
    });
  };

  const detach = () => {
    if (!driver || driver.name !== "tmux") {
      emit(rl, `${C.warn}Detaching from here works in tmux only. Use ${DETACH_KEYS}.${C.reset}`);
      return;
    }
    const result = detachWorkspace(driver, workspace);
    emit(
      rl,
      result.ok
        ? `${C.dim}workspace detached. agents and room keep running.${C.reset}`
        : `${C.warn}nothing to detach: ${result.error}${C.reset}`
    );
  };

  const close = (args: string[]) => {
    const result = closeFromConsole(room, { confirmed: closeConfirmed(args), driver });
    if (result.status === "needs-confirmation") {
      emit(
        rl,
        `${C.warn}/close stops this room's panes and sessions (this console included).${C.reset}\n` +
          `${C.dim}history and charter stay in the database. confirm with${C.reset} ${C.bold}/close yes${C.reset}`
      );
      return;
    }
    if (result.status === "nothing") {
      emit(rl, `${C.dim}no live session for "${room}".${C.reset}`);
      return;
    }
    emit(rl, `${C.dim}closed: ${result.sessions.join(", ")}${C.reset}`);
  };

  /**
   * `/<skill> @agent text` types the skill into that agent's pane, the way its
   * harness runs one; without `@agent` the room is asked, and whoever fits
   * picks it up.
   */
  const requestSkill = (skill: Skill, words: string[]) => {
    const target = words.find((word) => word.startsWith("@"))?.slice(1);
    const text = words.filter((word) => !word.startsWith("@")).join(" ");
    if (!target) {
      void say({
        message: `The human asks for the skill \`${skill.name}\`${text ? `: ${text}` : ""}. Whoever has the role for it, run it.`,
        attachmentIds: [],
      });
      return;
    }
    const harness = harnessFor(target);
    const invocation = skillLine(harness, skill.name, text);
    if (!invocation) {
      emit(rl, `${C.warn}don't know how ${target} runs skills; ask the room without @.${C.reset}`);
      return;
    }
    if (!skillVisibleTo(harness, skill)) {
      emit(rl, `${C.warn}${target} cannot see ${skill.name} (it is in ${skill.origin}); ask another agent, or the room without @.${C.reset}`);
      return;
    }
    const pane = driver && driver.name === "tmux" && sessionExists(driver, workspace)
      ? paneStates(driver, workspace).find((state) => state.agent === target)
      : undefined;
    if (!pane) {
      emit(rl, `${C.warn}no pane for ${target} in this workspace.${C.reset}`);
      return;
    }
    const typed = typeIntoPane(driver!, pane.paneId, invocation.line, { closeMenu: invocation.closeMenu });
    emit(
      rl,
      typed.ok
        ? `${C.dim}→ ${target}: ${invocation.line}${C.reset}`
        : `${C.warn}could not type into ${target}'s pane: ${typed.error}${C.reset}`
    );
  };

  const listAgents = () => {
    if (!driver) {
      emit(rl, `${C.warn}No multiplexer. ${INSTALL_HINT}${C.reset}`);
      return;
    }
    const panes =
      driver.name === "tmux" && sessionExists(driver, workspace)
        ? listTaggedPanes(driver, workspace)
        : [];
    const prefix = sessionName(room, "");
    const live = liveSessions(driver).filter((s) => s.startsWith(prefix.slice(0, -1)));
    const lines = [
      panes.length ? `${C.dim}panes:${C.reset} ${panes.map((p) => `${p.agent} (${p.paneId})`).join("  ")}` : "",
      live.length ? `${C.dim}sessions:${C.reset} ${live.join("  ")}` : "",
    ].filter(Boolean);
    emit(rl, lines.join("\n") || `${C.dim}nothing live in this room.${C.reset}`);
  };

  // The console writes approvals and plans itself; this brings back whoever they are for.
  const wakeRoom = () =>
    void fetch(`${options.baseUrl}/wake`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ room }),
    }).catch(() => undefined);

  // Lines typed here are already on screen; an answer from the questions popup is not.
  const typedHere = new Set<string>();
  const say = async (draft: { message: string; attachmentIds: string[] }) => {
    typedHere.add(draft.message.trim());
    try {
      const response = await fetch(`${options.baseUrl}/say`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ room, agent: me, message: draft.message, attachmentIds: draft.attachmentIds }),
      });
      if (!response.ok) {
        const body = (await response.json().catch(() => ({}))) as { error?: string };
        emit(rl, `${C.warn}not sent: ${body.error ?? response.status}${C.reset}`);
      }
    } catch (error) {
      emit(rl, `${C.warn}server unreachable: ${error instanceof Error ? error.message : error}${C.reset}`);
    }
  };

  const { attachFile, attachClipboard } = draftAttachments(rl, composer, pasteStream, {
    baseUrl: options.baseUrl,
    room,
    warn: (text) => emit(rl, text),
  });

  const openable: string[] = [];
  const openFile = (arg: string) => {
    const file = /^\d+$/.test(arg) ? openable[Number(arg) - 1] : arg && path.resolve(process.cwd(), arg.replace(/^~(?=\/)/, os.homedir()));
    if (!file) {
      emit(rl, openable.length ? openable.map((f, i) => `  /open ${i + 1}  ${path.relative(process.cwd(), f) || f}`).join("\n") : `${C.dim}no file mentioned yet; /open <path>${C.reset}`);
      return;
    }
    if (!driver || !sessionExists(driver, workspace)) {
      emit(rl, `${C.warn}/open needs the room's tmux workspace.${C.reset}`);
      return;
    }
    const opened = openInEditorPane(driver, workspace, [file], editorCommand());
    const shown = opened.ok ? toggleFilesTab(driver, workspace, "") : opened;
    if (!shown.ok) emit(rl, `${C.warn}could not open: ${shown.error}${C.reset}`);
  };

  // --- live feed -----------------------------------------------------------
  let alerted = "";
  const announced = new Set<string>();
  let alertTimer: NodeJS.Timeout | undefined;
  // With a lead the human hears one voice; teammates' messages stay in the
  // room, and /all brings them back here.
  let leads = new Set<string>();
  let declared = new Map<string, string>();

  // What each agent's pane shows right now goes to the bar above tmux's own, so
  // it is in sight with this pane zoomed. The declared status can be stale; the
  // harness's own spinner or prompt is not.
  if (statusPane) {
    const tracker = new LiveTracker();
    let lastLine = "";
    const refreshLive = () => {
      try {
        if (!sessionExists(driver!, workspace)) return;
        const agents = paneStates(driver!, workspace)
          .filter((p) => !["monitor", "files", "editor"].includes(p.agent))
          .map((p) => {
            const text = mux(driver!, ["capture-pane", "-p", "-J", "-t", p.paneId, "-S", "-25"]).out;
            return { agent: p.agent, reading: tracker.observe(p.paneId, text), declared: declared.get(p.agent) };
          });
        const line = renderLive(agents);
        if (line !== lastLine) {
          lastLine = line;
          process.stdout.write(`\x1b]2;${line}\x07`);
        }
      } catch {
        /* the workspace may be closing */
      }
    };
    refreshLive();
    const liveTimer = setInterval(refreshLive, 2000);
    liveTimer.unref();

    // An open [FOR YOU] question gets a row of its own above the live line,
    // and a new one opens the questions modal over whatever is on screen.
    let questionRow = "";
    let knowledgeShown: string | null | undefined;
    let mandateShown: boolean | undefined;
    // Questions already open when the console starts stay in the row; only new ones pop up.
    let popped: Set<number> | null = null;
    let bellsSince = Date.now();
    const refreshQuestions = async () => {
      try {
        const response = await fetch(`${options.baseUrl}/questions?room=${encodeURIComponent(room)}`);
        const { questions = [], knowledge = null, mandate = false } = (await response.json()) as {
          questions?: { n: number; messageId: number; text: string; ifNoAnswer?: IfNoAnswer | null; goesAt?: number; remindAt?: number }[];
          knowledge?: string | null;
          mandate?: boolean;
        };
        if (mandate !== mandateShown) {
          mandateShown = mandate;
          mux(driver!, mandate ? ["set-option", "-t", workspace, MANDATE_TAG, "1"] : ["set-option", "-u", "-t", workspace, MANDATE_TAG]);
        }
        if (knowledge !== knowledgeShown) {
          knowledgeShown = knowledge;
          mux(driver!, knowledge ? ["set-option", "-t", workspace, KB_TAG, knowledge] : ["set-option", "-u", "-t", workspace, KB_TAG]);
        }
        const first = questions[0];
        const row = first
          ? `${questions.length > 1 ? `(${questions.length} open) ` : ""}#${first.n} (${withoutYou(first)}) ${first.text.replace(/\[FOR YOU #\d+\]\s*/, "").split("\n")[0].slice(0, 140)}`
          : "";
        if (row !== questionRow) {
          questionRow = row;
          showQuestionRow(driver!, workspace, row || null);
        }
        const now = Date.now();
        // tmux passes the bell on to the terminal, over SSH too.
        if (bellDue(questions, bellsSince, now)) process.stdout.write("\x07");
        bellsSince = now;
        if (!popped) popped = new Set(questions.map((q) => q.messageId));
        const fresh = questions.filter((q) => !popped!.has(q.messageId));
        // Only once it is on screen: a question that came while nobody was attached pops up on return.
        if (fresh.length && openAskPopup(driver!, workspace)) fresh.forEach((q) => popped!.add(q.messageId));
      } catch {
        /* the server may be restarting */
      }
    };
    void refreshQuestions();
    const questionTimer = setInterval(() => void refreshQuestions(), 3000);
    questionTimer.unref();
  }
  let showAll = false;
  const controller = new AbortController();

  let lastMessageId = 0;
  const stream = async () => {
    const resume = lastMessageId ? `&after=${lastMessageId}` : "";
    const response = await fetch(`${options.baseUrl}/stream?room=${encodeURIComponent(room)}&agent=${encodeURIComponent(me)}${resume}`, {
      signal: controller.signal,
      headers: { Accept: "text/event-stream" },
    });
    if (!response.body) throw new Error("stream has no body");

    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";

    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });

      const frames = buffer.split("\n\n");
      buffer = frames.pop() ?? "";
      for (const frame of frames) {
        const event = frame.match(/^event: (.+)$/m)?.[1];
        const raw = frame.match(/^data: (.+)$/m)?.[1];
        if (!event || !raw) continue;
        let payload: unknown;
        try {
          payload = JSON.parse(raw);
        } catch {
          continue;
        }

        if (event === "message") {
          const message = payload as MessageInfo;
          lastMessageId = Math.max(lastMessageId, message.id);
          // With a lead, the human hears the lead talking to the human or the whole room.
          const aside =
            message.origin === "agent" &&
            leads.size > 0 &&
            (!leads.has(message.agent) || Boolean(message.to?.length && !message.to.includes(me)));
          const typed = message.origin === "human" && message.agent === me && typedHere.delete(message.content.trim());
          if (!typed && (showAll || !aside)) {
            emit(rl, renderMessage(message));
            if (message.origin === "agent") {
              const numbered = mentionedFiles(message.content, process.cwd()).map((file) => {
                if (!openable.includes(file)) openable.push(file);
                return `/open ${openable.indexOf(file) + 1} ${path.relative(process.cwd(), file) || file}`;
              });
              if (numbered.length) emit(rl, `${C.dim}  ${numbered.join("   ")}${C.reset}`);
            }
          }
        } else if (event === "status") {
          const participants = payload as ParticipantView[];
          leads = new Set(participants.filter((p) => p.active && p.role?.split(/,\s*/).includes("lead")).map((p) => p.agent));
          declared = new Map(participants.map((p) => [p.agent, p.status]));
          if (!statusPane) emit(rl, renderStatus(participants));
          const stuck = newAttention(needsAttention(participants), announced);
          const fingerprint = stuck.map(attentionKey).join(",");
          if (fingerprint !== alerted) {
            clearTimeout(alertTimer);
            // Codex reports approval_required before every escalation its own
            // reviewer then approves in seconds; only a block that lasts is a
            // prompt waiting for the human.
            if (fingerprint) {
              alertTimer = setTimeout(() => {
                for (const p of stuck.filter((s) => declared.get(s.agent) === s.status)) {
                  announced.add(attentionKey(p));
                  emit(
                    rl,
                    p.unreadLate
                      ? `${C.alert}${C.bold}→ ${p.agent} has not read the room for over 15 minutes${C.reset}  ` +
                          `look with ${C.bold}/attach ${p.agent}${C.reset}` +
                          `${C.dim} (Esc brings it back; in Codex its commands go on, elsewhere Esc stops the one running)${C.reset}`
                      : `${C.alert}${C.bold}→ ${p.agent} needs you${C.reset} ${C.dim}(${p.status})${C.reset}  ` +
                          `use ${C.bold}/attach ${p.agent}${C.reset}`
                  );
                }
              }, ATTENTION_DELAY_MS);
            }
          }
          alerted = fingerprint;
        }
      }
    }
  };

  // The server restarts (an upgrade, a crash, the Mac waking up) and the feed
  // ends with it; without reconnecting, the monitor went silent while the room
  // kept talking. It resumes after the last message it showed, so nothing
  // repeats and nothing is skipped.
  const follow = async () => {
    let delay = 1_000;
    let announced = false;
    while (!controller.signal.aborted) {
      try {
        await stream();
        delay = 1_000;
      } catch (error) {
        if (controller.signal.aborted) return;
        if (!announced) {
          emit(rl, `${C.warn}feed lost (${error instanceof Error ? error.message : error}); reconnecting…${C.reset}`);
          announced = true;
        }
      }
      if (controller.signal.aborted) return;
      await new Promise((resolve) => setTimeout(resolve, delay));
      delay = Math.min(delay * 2, 10_000);
      if (announced) {
        const up = await fetch(`${options.baseUrl}/health`).then((r) => r.ok).catch(() => false);
        if (up) {
          emit(rl, `${C.dim}feed reconnected.${C.reset}`);
          announced = false;
        }
      }
    }
  };
  void follow();

  // --- input ---------------------------------------------------------------
  rl.prompt();

  // Set while /prompt waits for the number, and then for the subject.
  let choosing: "prompt" | (typeof PROMPTS)[number] | null = null;
  const askSubject = (prompt: (typeof PROMPTS)[number]) => {
    emit(rl, `${C.dim}About what? Type or paste it, or a file's path; @agent first asks someone else. Enter = what the room is discussing.${C.reset}`);
    choosing = prompt;
  };
  const sendPrompt = (prompt: (typeof PROMPTS)[number], subject: string) => {
    const draft = composer.takeAll(subject);
    const message = promptMessage(prompt, draft.message);
    emit(rl, `${C.dim}sent: ${message}${C.reset}`);
    void say({ ...draft, message });
  };

  rl.on("line", (line) => {
    const text = line.trim();
    const waiting = choosing;
    choosing = null;
    if (waiting && !text.startsWith("/")) {
      if (waiting !== "prompt") {
        sendPrompt(waiting, text);
        return rl.prompt();
      }
      const picked = pickPrompt(text);
      if (picked) {
        if (picked.subject) sendPrompt(picked.prompt, picked.subject);
        else askSubject(picked.prompt);
        return rl.prompt();
      }
      if (!text) emit(rl, `${C.dim}cancelled${C.reset}`);
    }
    // Enter with something staged sends it, even with nothing typed. Enter on
    // an empty prompt with nothing staged still does nothing, as before.
    if (!text) {
      // Every token deleted: nothing of the draft is on the line any more.
      composer.clear();
      return rl.prompt();
    }

    if (text.startsWith("/")) {
      const [cmd, ...rest] = text.slice(1).split(/\s+/);
      switch (cmd) {
        case "attach":
          if (!rest[0]) emit(rl, `${C.warn}usage: /attach <agent>${C.reset}`);
          else attach(rest[0]);
          break;
        case "agents":
          listAgents();
          break;
        case "all":
          showAll = !showAll;
          emit(rl, `${C.dim}${showAll ? "showing every agent's messages" : leads.size ? `showing only the lead (${[...leads].join(", ")})` : "no lead in this room: every message shows"}${C.reset}`);
          break;
        case "who":
          void fetch(`${options.baseUrl}/who?room=${encodeURIComponent(room)}`)
            .then((r) => r.json())
            .then((d) => {
              const participants = (d as { participants?: ParticipantView[] }).participants ?? [];
              emit(rl, participants.map((p) => renderParticipant(p)).join("  ") || `${C.dim}room is empty${C.reset}`);
            })
            .catch(() => emit(rl, `${C.warn}server unreachable${C.reset}`));
          break;
        case "panes":
        case "hide":
        case "show": {
          // Bare /show is the draft; /show <pane> is a pane.
          if (cmd === "show" && !rest[0]) {
            emit(
              rl,
              composer.empty
                ? `${C.dim}nothing pasted or attached in the draft.${C.reset}`
                : `${C.dim}in the draft:${C.reset}\n${composer.list().map((item) => `  ${item}`).join("\n")}`
            );
            break;
          }
          if (!driver || driver.name !== "tmux" || !sessionExists(driver, workspace)) {
            emit(rl, `${C.warn}no tmux workspace for this room.${C.reset}`);
            break;
          }
          if (cmd === "panes") {
            const states = paneStates(driver, workspace);
            emit(rl, states.map((p) => `${p.hidden ? C.dim + "[ ]" : "[x]"} ${p.agent}${C.reset}`).join("  ") || `${C.dim}no panes.${C.reset}`);
            break;
          }
          if (!rest[0]) {
            emit(rl, `${C.warn}usage: /${cmd} <pane>${C.reset}`);
            break;
          }
          const result = setPaneVisible(driver, workspace, rest[0], cmd);
          emit(rl, result.ok ? `${C.dim}${rest[0]}: ${result.hidden ? "hidden" : "visible"}${C.reset}` : `${C.warn}${result.error}${C.reset}`);
          break;
        }
        case "fresh":
          if (!rest[0]) {
            emit(rl, `${C.warn}usage: /fresh <agent>${C.reset}`);
            break;
          }
          void Promise.all([import("./fresh.js"), import("./db/index.js")]).then(async ([fresh, dbModule]) => {
            const db = dbModule.openDb();
            try {
              const result = await fresh.freshAgent(db, room, rest[0].replace(/^@/, ""), { force: rest[1] === "now" });
              emit(rl, `${result.ok ? C.dim : C.warn}${result.detail}${C.reset}`);
              if (result.asked) wakeRoom();
            } catch (error) {
              emit(rl, `${C.warn}${error instanceof Error ? error.message : String(error)}${C.reset}`);
            } finally {
              db.close();
            }
          });
          break;
        case "approve":
          void Promise.all([import("./cast.js"), import("./db/index.js")]).then(([cast, dbModule]) => {
            const db = dbModule.openDb();
            try {
              const result = cast.approvePlan(db, room);
              emit(rl, result.ok ? `${C.dim}${result.detail}${C.reset}` : `${C.warn}${result.detail}${C.reset}`);
              if (result.ok) wakeRoom();
            } finally {
              db.close();
            }
          });
          break;
        case "prompt": {
          const typed = text.slice("/prompt".length).trim();
          const picked = pickPrompt(typed);
          if (picked?.subject) sendPrompt(picked.prompt, picked.subject);
          else if (picked) askSubject(picked.prompt);
          else {
            emit(rl, `${promptMenu()}\n${C.dim}Type the number (Enter cancels).${C.reset}`);
            choosing = "prompt";
          }
          break;
        }
        case "mandate":
          void Promise.all([import("./store.js"), import("./db/index.js")]).then(([store, dbModule]) => {
            const db = dbModule.openDb();
            try {
              const word = rest[0]?.toLowerCase() ?? "on";
              if (word === "on" || word === "off") {
                store.typeMandate(db, room, word === "on");
                wakeRoom();
              }
              emit(rl, `${C.dim}mandate ${store.roomMandate(db, room) ? "on" : "off"} · /mandate · /mandate off · /mandate status${C.reset}`);
            } catch (error) {
              emit(rl, `${C.warn}${error instanceof Error ? error.message : String(error)}${C.reset}`);
            } finally {
              db.close();
            }
          });
          break;
        case "allow":
        case "deny":
          void answerApprovals(room, cmd, rest).then((result) => {
            emit(rl, result.text);
            if (result.decided.length) wakeRoom();
          });
          break;
        case "remove":
        case "add": {
          if (!rest[0]) {
            emit(rl, `${C.warn}usage: /${cmd} <agent>${cmd === "add" ? " [role]" : ""}${C.reset}`);
            break;
          }
          void Promise.all([import("./cast.js"), import("./db/index.js")]).then(([cast, dbModule]) => {
            const db = dbModule.openDb();
            try {
              if (cmd === "remove") {
                const result = cast.removeAgent(db, room, rest[0]);
                emit(rl, result.ok ? `${C.dim}${result.detail}${C.reset}` : `${C.warn}${result.detail}${C.reset}`);
                return;
              }
              // `/add codex sim` confirms another instance; any other words are the role.
              const words = rest.slice(1);
              const confirmed = words.some((word) => CONFIRMATIONS.has(word.toLowerCase()));
              const role = words.filter((word) => !CONFIRMATIONS.has(word.toLowerCase())).join(" ") || undefined;
              const result = cast.addAgent(db, room, rest[0], role, { confirmed });
              if (result.ok) emit(rl, `${C.dim}${result.detail}${C.reset}`);
              else if (result.confirm) {
                emit(
                  rl,
                  `${C.warn}${rest[0]} is already in the room.${C.reset} ${C.dim}another instance spends its own tokens; confirm with${C.reset} ` +
                    `${C.bold}/add ${rest[0]}${role ? ` ${role}` : ""} yes${C.reset} ${C.dim}to open ${result.confirm}, or ${C.reset}${C.bold}/remove ${rest[0]}${C.reset}${C.dim} first to replace it${C.reset}`
                );
              } else emit(rl, `${C.warn}${result.detail}${C.reset}`);
            } finally {
              db.close();
            }
          });
          break;
        }
        case "skills": {
          const filter = rest.join(" ").toLowerCase();
          const found = rescanSkills().filter(
            (skill) => !filter || skill.name.toLowerCase().includes(filter) || skill.description.toLowerCase().includes(filter)
          );
          emit(rl, renderSkills(found));
          break;
        }
        case "reload": {
          // respawn-pane restarts the pane's own command, so the monitor comes
          // back as it was launched, with the code now on disk.
          const pane = process.env.TMUX_PANE;
          if (!pane || !driver || driver.name !== "tmux") {
            emit(rl, `${C.warn}/reload works in the workspace pane only; here, /quit and open it again.${C.reset}`);
            break;
          }
          mux(driver, ["respawn-pane", "-k", "-t", pane]);
          break;
        }
        case "detach":
          detach();
          break;
        case "close":
          close(rest);
          break;
        case "open":
          openFile(rest.join(" "));
          break;
        case "paste":
          attachClipboard();
          break;
        case "file":
          if (!rest.length) emit(rl, `${C.warn}uso: /file <caminho>${C.reset}`);
          else attachFile(text.slice(text.indexOf(" ") + 1).trim());
          break;
        case "kb":
          void Promise.all([import("./knowledge.js"), import("./db/index.js"), import("./store.js")]).then(([kb, dbModule, store]) => {
            const db = dbModule.openDb();
            try {
              const project = store.roomCharter(db, room)?.knowledge;
              const [action, idText] = rest;
              // "/kb all" approves every pending update of this room's base, "/kb reject all" turns them all down.
              const everything = action === "all" || idText === "all";
              if (everything && project) {
                const approve = action !== "reject";
                const decided = kb.pendingKnowledge(db, project).map((p) => kb.decideKnowledge(db, p.id, approve)).filter(Boolean);
                emit(
                  rl,
                  decided.length
                    ? `${C.dim}${approve ? "approved" : "rejected"} ${decided.length} update(s): ${decided.map((d) => `#k${d!.id} ${d!.section}`).join(", ")}${C.reset}`
                    : `${C.dim}nothing waiting in "${project}".${C.reset}`
                );
                if (decided.length) wakeRoom();
                return;
              }
              const id = Number((idText ?? action ?? "").replace(/^#?k?/i, ""));
              if ((action === "approve" || action === "reject") && Number.isInteger(id)) {
                const decided = kb.decideKnowledge(db, id, action === "approve");
                emit(rl, decided ? `${C.dim}#k${id} ${decided.status}: ${decided.project} › ${decided.section}${C.reset}` : `${C.warn}no pending update #k${id}${C.reset}`);
                if (decided) wakeRoom();
                return;
              }
              if (action === "use" && idText) {
                kb.readKnowledge(db, room, "human", idText === "none" ? null : idText);
                emit(rl, `${C.dim}this room now uses the knowledge base "${idText}"${C.reset}`);
                return;
              }
              if (Number.isInteger(id) && id > 0) {
                const proposal = kb.knowledgeProposal(db, id);
                emit(rl, proposal ? `${C.bold}#k${id} ${proposal.project} › ${proposal.section}${C.reset} ${C.dim}(${proposal.proposedBy}, ${proposal.status})${C.reset}\n${proposal.body}` : `${C.warn}no update #k${id}${C.reset}`);
                return;
              }
              if (!project) {
                const projects = kb.knowledgeProjects(db).map((p) => p.project);
                emit(rl, `${C.dim}this room has no knowledge base${projects.length ? ` (existing: ${projects.join(", ")})` : ""}. /kb use <name> to choose one.${C.reset}`);
                return;
              }
              const sections = kb.knowledgeSections(db, project);
              const pending = kb.pendingKnowledge(db, project);
              emit(
                rl,
                `${C.bold}${project}${C.reset} ${C.dim}— ${sections.length} section(s): ${sections.map((s) => s.section).join(", ") || "none yet"}${C.reset}` +
                  (pending.length
                    ? `\n${C.dim}waiting for you:${C.reset}\n${pending.map((p) => `  #k${p.id} ${p.section} (${p.proposedBy})${p.reason ? ` ${C.dim}${p.reason}${C.reset}` : ""}`).join("\n")}\n${C.dim}/kb <n> to read, /kb approve <n>, /kb reject <n>, /kb all to approve them all${C.reset}`
                    : "")
              );
            } finally {
              db.close();
            }
          });
          break;
        case "usage":
          void import("./usage.js").then(({ renderUsage, roomUsage }) =>
            emit(rl, `${C.dim}last ${Number(rest[0]) || 7} day(s); cache reads cost a fraction of input${C.reset}\n${renderUsage(roomUsage({ room, days: Number(rest[0]) || 7 }))}`)
          );
          break;
        case "clear":
          // The screen and the pane's scrollback; the room's history and the draft stay.
          process.stdout.write("\x1b[2J\x1b[3J\x1b[H");
          if (process.env.TMUX_PANE && driver?.name === "tmux") mux(driver, ["clear-history", "-t", process.env.TMUX_PANE]);
          break;
        case "help":
          emit(rl, HELP);
          break;
        case "quit":
        case "exit":
          if (statusPane) {
            emit(rl, `${C.dim}this pane is always open. /detach leaves the workspace, /close yes ends the room.${C.reset}`);
            break;
          }
          rl.close();
          return;
        default: {
          const skill = skills.find((candidate) => candidate.name === cmd);
          if (!skill) {
            emit(rl, `${C.warn}unknown command: /${cmd} — /help, /skills${C.reset}`);
            break;
          }
          requestSkill(skill, rest);
        }
      }
      return rl.prompt();
    }

    // One message, whatever it is made of: typed text, pasted blocks, or both.
    const draft = composer.takeAll(text);
    if (draft.message || draft.attachmentIds.length) void say(draft);
    rl.prompt();
  });

  await new Promise<void>((resolve) => {
    rl.on("close", () => {
      stopBracketedPaste();
      controller.abort();
      console.log(`\n${C.dim}console closed. The agents keep running.${C.reset}`);
      resolve();
    });
  });
}
