import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { LAUNCHERS, harnessFor } from "./invite.js";
import { resolveConvention } from "./presets.js";
import { EFFORTS } from "./types.js";
import type { Effort, RosterEntry } from "./types.js";

export interface OpenFlags {
  brief?: string;
  reuse: boolean;
  convention?: string;
  tools: string[];
  invite: string[];
  roles: Map<string, string>;
  models: Map<string, string>;
  efforts: Map<string, Effort>;
  /** Create the room even when its name is close to an existing one. */
  forceNew?: boolean;
  /** The knowledge base this room reads and adds to. */
  knowledge?: string;
  /** A new team starts with its lead alone, who sizes the task and proposes the rest. */
  plan: boolean;
  /** Who talks to the human: an agent, false for nobody, undefined to pick one. */
  lead?: string | false;
  dryRun: boolean;
  detached: boolean;
  monitor: boolean;
  files: boolean;
  /** Undecided until the defaults are applied; on unless someone says off. */
  mouse?: boolean;
  defaults: boolean;
}

/** A mistake in what was typed: shown as its message alone, never as a stack trace. */
export class UsageError extends Error {}

/** Flags that take a value, each with how to write it. */
const VALUE_FLAGS: Record<string, string> = {
  "--brief": '--brief "what the room is for"',
  "--convention": "--convention caveman,ponytail",
  "--tool": "--tool rtk,graphify",
  "--invite": "--invite claude,codex",
  "--role": '--role codex="code reviewer"',
  "--model": "--model claude=opus,codex=gpt-5.5",
  "--effort": "--effort claude=high,codex=medium",
  "--kb": "--kb my-project",
  "--lead": "--lead claude",
};
const SWITCHES = [
  "--no-plan", "--reuse", "--dry-run", "--detached", "--no-monitor", "--no-files",
  "--no-lead", "--no-defaults", "--new", "--mouse", "--no-mouse",
];
const FLAGS = [...Object.keys(VALUE_FLAGS), ...SWITCHES];
const COMMA_LISTS = new Set(["--convention", "--tool", "--invite", "--model", "--effort"]);
/** An empty value clears these two; for any other flag it is a missing one. */
const CLEARABLE = new Set(["--brief", "--convention"]);

function editDistance(a: string, b: string): number {
  let row = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i += 1) {
    const next = [i];
    for (let j = 1; j <= b.length; j += 1) {
      next.push(Math.min(row[j] + 1, next[j - 1] + 1, row[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1)));
    }
    row = next;
  }
  return row[b.length];
}

function closest(word: string, options: string[]): string | undefined {
  return options
    .map((option) => ({ option, distance: editDistance(word.toLowerCase(), option) }))
    .filter(({ distance }) => distance <= 2)
    .sort((a, b) => a.distance - b.distance)[0]?.option;
}

/** What is wrong with an argument that is no flag, and how to write it. */
function explainArgument(argv: string[], at: number, lastFlag: string | undefined): string {
  const arg = argv[at];
  const next = argv[at + 1];
  if (/^[-–—]+$/.test(arg)) {
    const joined = `--${next}`;
    return FLAGS.includes(joined)
      ? `"${arg} ${next}" has a space in it. Write it together: ${VALUE_FLAGS[joined] ?? joined}`
      : `"${arg}" on its own is not a flag.\nFlags: ${FLAGS.join(", ")}`;
  }
  const dashed = /^[-–—]+([^=]+)(=?)/.exec(arg);
  if (dashed) {
    const typed = arg.split("=")[0];
    const flag = `--${dashed[1].toLowerCase()}`;
    const known = FLAGS.includes(flag) ? flag : undefined;
    if (known && dashed[2]) {
      return VALUE_FLAGS[known]
        ? `"${typed}=" does not work here. Use a space before the value: ${VALUE_FLAGS[known]}`
        : `${known} takes no value. Write just ${known}`;
    }
    const meant = known ?? closest(flag, FLAGS);
    return meant
      ? `Unknown flag "${typed}". Did you mean ${meant}? Example: ${VALUE_FLAGS[meant] ?? meant}`
      : `Unknown flag "${typed}".\nFlags: ${FLAGS.join(", ")}`;
  }
  if (lastFlag && /^[“”‘’]/.test(argv[at - 1])) {
    return `The text after ${lastFlag} uses curly quotes, which the shell does not understand. Use straight quotes: ${VALUE_FLAGS[lastFlag]}`;
  }
  if (lastFlag && COMMA_LISTS.has(lastFlag)) {
    return `Unexpected "${arg}" after ${lastFlag}. Separate items with commas and no spaces: ${VALUE_FLAGS[lastFlag]}`;
  }
  if (lastFlag) return `Unexpected "${arg}" after ${lastFlag}. Put text with spaces in quotes: ${VALUE_FLAGS[lastFlag]}`;
  const undashed = `--${arg.toLowerCase()}`;
  if (FLAGS.includes(undashed)) return `"${arg}" is missing its dashes: ${VALUE_FLAGS[undashed] ?? undashed}`;
  return `Unexpected "${arg}". Only flags go after the room name.\nFlags: ${FLAGS.join(", ")}`;
}

/** More instances than this of one agent is almost always a typo that would burn tokens. */
export const MAX_INSTANCES = 5;

/**
 * "claude*3" or "claude:3" is three instances in total: claude, claude-2,
 * claude-3. Instances already listed count toward it and names are never
 * repeated, so "claude,claude*2" is claude and claude-2.
 */
export function expandInvite(entries: string[]): string[] {
  const agents: string[] = [];
  for (const entry of entries) {
    const match = /^(.+?)[*:](\d+)$/.exec(entry.trim());
    if (!match) {
      if (!agents.includes(entry.trim())) agents.push(entry.trim());
      continue;
    }
    const [, name, countText] = match;
    const count = Number(countText);
    if (count < 1 || count > MAX_INSTANCES) {
      throw new UsageError(`"${entry}": between 1 and ${MAX_INSTANCES} instances of one agent`);
    }
    const base = harnessFor(name);
    // n instances in total: those already listed count toward it.
    const already = agents.filter((agent) => harnessFor(agent) === base).length;
    for (let added = already, n = 1; added < count; n += 1) {
      const candidate = n === 1 ? base : `${base}-${n}`;
      if (agents.includes(candidate)) continue;
      agents.push(candidate);
      added += 1;
    }
  }
  return agents;
}

export function parseOpenFlags(argv: string[]): OpenFlags {
  const flags: OpenFlags = {
    reuse: false,
    tools: [],
    invite: [],
    roles: new Map(),
    models: new Map(),
    efforts: new Map(),
    plan: true,
    dryRun: false,
    detached: false,
    monitor: true,
    files: true,

    defaults: true,
  };
  // The value flag just read, while a loose word could still belong to it.
  let lastFlag: string | undefined;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const value = () => {
      const given = argv[i + 1];
      if (given === undefined || FLAGS.includes(given) || (!given.trim() && !CLEARABLE.has(arg))) {
        throw new UsageError(`${arg} needs a value. Example: ${VALUE_FLAGS[arg]}`);
      }
      i += 1;
      return given;
    };
    const pair = (text: string) => {
      const [agent, ...rest] = text.split("=");
      if (!agent.trim() || !rest.join("=").trim()) {
        throw new UsageError(`${arg} "${text}" must be agent=value. Example: ${VALUE_FLAGS[arg]}`);
      }
      return [agent.trim(), rest.join("=").trim()];
    };
    const pairs = () => value().split(",").filter((text) => text.trim()).map(pair);
    if (arg === "--brief") flags.brief = value();
    else if (arg === "--convention") {
      flags.convention = value();
      try {
        resolveConvention(flags.convention);
      } catch (error) {
        throw new UsageError((error as Error).message);
      }
    }
    else if (arg === "--tool") flags.tools.push(...value().split(",").filter(Boolean));
    else if (arg === "--invite") flags.invite = expandInvite([...flags.invite, ...value().split(",").filter(Boolean)]);
    else if (arg === "--role") {
      const text = value();
      if (/,\s*(claude|codex|agy)(-[\w-]+)?=/.test(text)) {
        throw new UsageError("--role takes one agent at a time. Repeat it: --role claude=writer --role codex=reviewer");
      }
      const [agent, role] = pair(text);
      flags.roles.set(agent, role);
    } else if (arg === "--model") for (const [agent, model] of pairs()) flags.models.set(agent, model);
    else if (arg === "--effort") {
      for (const [agent, effort] of pairs()) flags.efforts.set(agent, parseEffort(effort));
    } else if (arg === "--no-plan") flags.plan = false;
    else if (arg === "--kb") flags.knowledge = value();
    else if (arg === "--reuse") flags.reuse = true;
    else if (arg === "--dry-run") flags.dryRun = true;
    else if (arg === "--detached") flags.detached = true;
    else if (arg === "--no-monitor") flags.monitor = false;
    else if (arg === "--no-files") flags.files = false;
    else if (arg === "--lead") flags.lead = value();
    else if (arg === "--no-lead") flags.lead = false;
    else if (arg === "--no-defaults") flags.defaults = false;
    else if (arg === "--new") flags.forceNew = true;
    else if (arg === "--mouse") flags.mouse = true;
    else if (arg === "--no-mouse") flags.mouse = false;
    else throw new UsageError(explainArgument(argv, i, lastFlag));
    lastFlag = VALUE_FLAGS[arg] ? arg : undefined;
  }
  checkAgents(flags);
  return flags;
}

function checkAgents(flags: OpenFlags): void {
  if (!flags.invite.length) return;
  const known = Object.keys(LAUNCHERS);
  for (const agent of flags.invite) {
    if (known.includes(harnessFor(agent))) continue;
    const meant = closest(agent, known);
    throw new UsageError(`Unknown agent "${agent}" in --invite.${meant ? ` Did you mean ${meant}?` : ""} Available: ${known.join(", ")}`);
  }
  const named: [string, string[]][] = [
    ["--role", [...flags.roles.keys()]],
    ["--model", [...flags.models.keys()]],
    ["--effort", [...flags.efforts.keys()]],
    ["--lead", flags.lead ? [flags.lead] : []],
  ];
  for (const [flag, agents] of named) {
    const missing = agents.find((agent) => !flags.invite.includes(agent));
    if (missing) throw new UsageError(`${flag} names "${missing}", who is not in --invite (${flags.invite.join(", ")}).`);
  }
}

/**
 * A new room's name that looks like a slip of the keyboard: a comma, colon or
 * quote typed with it, or a space around it. `open` would otherwise create a
 * second, empty room next to the one meant.
 */
export function roomNameSlip(name: string): string | null {
  const clean = name.trim().replace(/^[,;:.!?'"`]+|[,;:.!?'"`]+$/g, "").trim();
  return clean && clean !== name ? clean : null;
}

/** An existing room this new name only differs from in case, punctuation or spacing. */
export function nearRoom(name: string, existing: string[]): string | null {
  const key = (value: string) => value.toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");
  const wanted = key(name);
  return (wanted && existing.find((room) => room !== name && key(room) === wanted)) || null;
}

export function parseEffort(value: string): Effort {
  const effort = value === "xhigh" ? "max" : value;
  if (!(EFFORTS as readonly string[]).includes(effort)) throw new UsageError(`effort "${value}": one of ${EFFORTS.join(", ")}`);
  return effort as Effort;
}

export interface OpenDefaults {
  tools?: string[];
  convention?: string;
  invite?: string[];
  mouse?: boolean;
  /** Harness preference for the lead, or false to never pick one. */
  lead?: string[] | false;
}

export function defaultsPath(): string {
  return process.env.AI_ROOM_CONFIG || path.join(os.homedir(), ".ai-room", "config.json");
}

/** `~/.ai-room/config.json` → `{"defaults": {"tools": [...], "convention": "...", "invite": [...]}}`. */
export function loadOpenDefaults(file = defaultsPath()): OpenDefaults {
  try {
    const parsed = JSON.parse(fs.readFileSync(file, "utf8")) as { defaults?: OpenDefaults };
    const d = parsed.defaults ?? {};
    const list = (value: unknown) =>
      Array.isArray(value) ? value.filter((v): v is string => typeof v === "string" && v.length > 0) : undefined;
    return {
      tools: list(d.tools),
      convention: typeof d.convention === "string" && d.convention ? d.convention : undefined,
      invite: list(d.invite),
      mouse: typeof d.mouse === "boolean" ? d.mouse : undefined,
      lead: d.lead === false ? false : list(d.lead),
    };
  } catch {
    return {};
  }
}

/**
 * The machine's defaults fill what a NEW room was not given. A room that
 * already exists keeps its own charter: reopening it must never rewrite it
 * with whatever the defaults say today.
 */
/**
 * Codex runs out of usage first, so it leads only when nobody else can. Order
 * is by harness; the first invited instance of the first harness wins.
 */
export const LEAD_PREFERENCE = ["claude", "agy", "codex"];

export const LEAD_ROLE = "lead";

export function isLead(role: string | undefined): boolean {
  return Boolean(role?.split(/,\s*/).includes(LEAD_ROLE));
}

export function pickLead(agents: string[], preference: string[] = LEAD_PREFERENCE): string | null {
  for (const harness of preference) {
    const agent = agents.find((candidate) => harnessFor(candidate) === harness);
    if (agent) return agent;
  }
  return agents.find((agent) => agent !== "human") ?? null;
}

/** The lead's role, keeping whatever else the agent was asked to be. */
export function withLeadRole(role: string | undefined): string {
  return role && !isLead(role) ? `${LEAD_ROLE}, ${role}` : role ?? LEAD_ROLE;
}

/**
 * A new room with several agents gets one lead, the only one who talks to the
 * human, and the convention that says how. Asked or picked; `--no-lead` or
 * `"lead": false` opts out, and a single agent needs no lead.
 */
export function assignLead(flags: OpenFlags, preference: string[] | false | undefined): OpenFlags {
  if (flags.lead === false || preference === false || flags.invite.length < 2) return flags;
  if ([...flags.roles.values()].some(isLead)) return withLeadConvention(flags);
  const lead = typeof flags.lead === "string" ? flags.lead : pickLead(flags.invite, preference ?? LEAD_PREFERENCE);
  if (!lead) return flags;
  const roles = new Map(flags.roles);
  roles.set(lead, withLeadRole(roles.get(lead)));
  return withLeadConvention({ ...flags, roles });
}

function withLeadConvention(flags: OpenFlags): OpenFlags {
  const presets = (flags.convention ?? "").split(",").map((name) => name.trim()).filter(Boolean);
  return presets.includes("lead") ? flags : { ...flags, convention: [...presets, "lead"].join(",") };
}

export function withDefaults(flags: OpenFlags, defaults: OpenDefaults, roomIsNew: boolean): OpenFlags {
  // The mouse is how this terminal is used, not part of a room's charter, so it
  // applies on every open. On by default: dragging copies to the clipboard, so
  // it no longer costs the terminal's own copy and paste.
  const mouse = flags.mouse ?? (flags.defaults ? defaults.mouse : undefined) ?? true;
  if (!roomIsNew) return { ...flags, mouse };
  if (!flags.defaults) return assignLead({ ...flags, mouse }, undefined);
  return assignLead(
    {
      ...flags,
      mouse,
      tools: flags.tools.length ? flags.tools : defaults.tools ?? [],
      convention: flags.convention ?? defaults.convention,
      invite: flags.invite.length ? flags.invite : defaults.invite ?? [],
    },
    defaults.lead
  );
}

export interface CharterPatch {
  room: string;
  brief?: string | null;
  conventionPreset?: string | null;
  tools?: string[];
  roster?: RosterEntry[];
  knowledge?: string;
}

/**
 * Only the flags actually given become charter fields. Sending every field on
 * every run made a second `ai-room open <room>` — the reattach path — wipe the
 * brief, the tooling and the roster of the room it was supposed to reopen.
 */
export function charterPatch(room: string, flags: OpenFlags): CharterPatch {
  const patch: CharterPatch = { room };
  if (flags.brief !== undefined) {
    patch.brief = flags.plan || !flags.brief ? flags.brief : `${flags.brief}\n\nGo straight to the work: no plan to bring to the human first.`;
  }
  if (flags.convention !== undefined) patch.conventionPreset = flags.convention;
  if (flags.tools.length) patch.tools = flags.tools;
  if (flags.knowledge) patch.knowledge = flags.knowledge;
  if (flags.invite.length) {
    patch.roster = flags.invite.map((agent) => ({
      agent,
      harness: harnessFor(agent),
      role: flags.roles.get(agent),
      model: flags.models.get(agent),
      effort: flags.efforts.get(agent),
    }));
  }
  return patch;
}

/**
 * Reopening without --invite brings back the cast the charter already knows,
 * so a bare `ai-room open <room>` restores the workspace instead of attaching
 * to an empty one. The human is a participant, never a launchable harness.
 */
export function agentsToLaunch(flags: OpenFlags, roster: RosterEntry[]): string[] {
  const held = new Set(roster.filter((entry) => entry.held).map((entry) => entry.agent));
  const agents = flags.invite.length ? flags.invite : roster.map((entry) => entry.agent).filter((agent) => agent !== "human");
  return agents.filter((agent) => !held.has(agent));
}

export type ReuseVerdict =
  | { kind: "new" }
  | { kind: "reattach" }
  | { kind: "continue" }
  | { kind: "conflict"; messages: number; currentBrief: string | null };

/**
 * Whether `open` may write this brief over the room it found.
 *
 * Reopening a room by name is how you reattach, so it has to stay silent and
 * free. But a room carries a whole task: its history, its cursors and the
 * identities that read them. Dropping a different brief into one that already
 * has a conversation quietly merges two tasks, and the agents have to argue
 * their way out of the old history.
 */
export function reuseVerdict(params: {
  roomExists: boolean;
  messages: number;
  currentBrief: string | null;
  newBrief?: string;
  reuse: boolean;
}): ReuseVerdict {
  if (!params.roomExists) return { kind: "new" };
  if (params.newBrief === undefined) return { kind: "reattach" };
  if (params.reuse) return { kind: "continue" };
  if (params.messages === 0) return { kind: "continue" };
  const same = (params.currentBrief ?? "").trim() === params.newBrief.trim();
  if (same) return { kind: "continue" };
  return { kind: "conflict", messages: params.messages, currentBrief: params.currentBrief };
}

export type JoinState = "joined" | "starting" | "join_failed";

export interface JoinReport {
  agent: string;
  harness: string;
  state: JoinState;
  waitedMs: number;
  detail?: string;
}

/**
 * Did the processes `open` started actually enter the room?
 *
 * Launching a pane is not joining: a harness can stop at its own directory
 * trust prompt, or fail to reach the server, and the workspace then looks
 * healthy while the room is empty. `open` waits a little and says which agents
 * made it, instead of leaving the human to discover it pane by pane.
 */
export function classifyJoins(
  launched: { agent: string; harness: string }[],
  joinedAgents: Set<string>,
  waitedMs: number,
  graceMs: number
): JoinReport[] {
  return launched.map(({ agent, harness }) => {
    if (joinedAgents.has(agent)) return { agent, harness, state: "joined" as const, waitedMs };
    return {
      agent,
      harness,
      state: waitedMs >= graceMs ? ("join_failed" as const) : ("starting" as const),
      waitedMs,
      detail:
        waitedMs >= graceMs
          ? "process started but never called room_join — check its pane for a trust or approval prompt"
          : undefined,
    };
  });
}
