import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import { fileURLToPath } from "node:url";
import os from "node:os";
import path from "node:path";
import { claudeJson, codexDir, onPath, runnableBin } from "./platform.js";
import {
  INSTALL_HINT,
  detectMultiplexer,
  ensureWorkspace,
  killWorkspace,
  liveSessions,
  sessionExists,
  sessionName,
  startSession,
  selfCommand,
  clipboardCommand,
  workspaceName,
} from "./session.js";
import type { MultiplexerDriver, PaneSpec, WorkspaceResult } from "./session.js";
import type { Effort, RosterEntry } from "./types.js";

/**
 * How one instance is launched. `env` is where an account plugs in later: a
 * second Claude login is the same CLI with its own CLAUDE_CONFIG_DIR.
 */
export interface LaunchProfile {
  model?: string;
  effort?: Effort;
  env?: Record<string, string>;
  /** Session id to start with, so the session can be found again after a crash. */
  sessionId?: string;
  /** Session id to continue instead of starting a new one. */
  resume?: string;
}

export interface AgentLauncher {
  bin: string;
  /**
   * argv for an INTERACTIVE run seeded with `prompt`. Interactive is the point:
   * a headless run resolves its own approval prompts, so attaching to it later
   * would leave the human nothing to answer.
   */
  args: (prompt: string) => string[];
  /** Flags for a model and a reasoning effort, in this CLI's own words. */
  level: (profile: LaunchProfile) => string[];
  /** Flags that start a new session under a chosen id. */
  pinSession?: (id: string) => string[];
  /** argv after the binary that continues session `id` with `prompt`. */
  resume?: (id: string, prompt: string, level: string[]) => string[];
}

export const LAUNCHERS: Record<string, AgentLauncher> = {
  claude: {
    bin: "claude",
    args: (prompt) => [...(gateInstalled("claude") ? ["--dangerously-skip-permissions"] : []), prompt],
    level: ({ model, effort }) => [...(model ? ["--model", model] : []), ...(effort ? ["--effort", effort] : [])],
    pinSession: (id) => ["--session-id", id],
    resume: (id, prompt, level) => [...level, ...(gateInstalled("claude") ? ["--dangerously-skip-permissions"] : []), "--resume", id, prompt],
  },
  // Claude's auto mode comes from its own settings. Codex's equivalent is a
  // reviewer that approves safe requests and still asks for the rest. agy has
  // none: it skips its prompts only when ai-room's gate is there to decide.
  codex: {
    bin: "codex",
    args: (prompt) => ["--approve-for-me", prompt],
    level: ({ model, effort }) => [
      ...(model ? ["-m", model] : []),
      ...(effort ? ["-c", `model_reasoning_effort="${effort === "max" ? "xhigh" : effort}"`] : []),
    ],
    resume: (id, prompt, level) => ["resume", ...level, "--approve-for-me", id, prompt],
  },
  agy: {
    bin: "agy",
    args: (prompt) => [...(gateInstalled("agy") ? ["--dangerously-skip-permissions"] : ["--mode", "accept-edits"]), "-i", prompt],
    level: ({ model, effort }) => [...(model ? ["--model", model] : []), ...(effort ? ["--effort", effort] : [])],
  },
};

/**
 * With ai-room's gate in a harness's hooks, the gate is the check inside a
 * room and the harness's own prompts are skipped there: only what cannot be
 * undone waits for the human. Without the gate nothing would check anything,
 * so the prompts stay.
 */
const GATE_HOOKS: Record<string, string> = {
  agy: path.join(".gemini", "config", "hooks.json"),
  claude: path.join(".claude", "settings.json"),
};

export function gateInstalled(harness: string, home = process.env.AI_ROOM_HOOKS_HOME || os.homedir()): boolean {
  const relative = GATE_HOOKS[harness];
  if (!relative) return false;
  try {
    const config = JSON.parse(fs.readFileSync(path.join(home, relative), "utf8")) as Record<string, unknown>;
    const named = harness === "claude" ? { claude: config.hooks } : config;
    return Object.values(named as Record<string, { enabled?: boolean; PreToolUse?: { hooks?: { command?: string }[] }[] }>).some(
      (hook) => hook?.enabled !== false && Boolean(hook?.PreToolUse?.some((group) => group.hooks?.some((h) => h.command?.includes("ai-room-gate"))))
    );
  } catch {
    return false;
  }
}

export function launchProfile(entry: RosterEntry | undefined): LaunchProfile {
  return { model: entry?.model, effort: entry?.effort };
}

/**
 * How each harness can be resumed once its turn has ended, and the environment
 * variable where it hands its own session id to the processes it spawns. Ending
 * the turn is the only state in which nothing is being inferred, so an agent
 * that cannot be resumed must not be told to reach it.
 */
export const WAKE_BY_HARNESS: Record<string, { kind: string; env: string }> = {
  codex: { kind: "codex-queue", env: "CODEX_THREAD_ID" },
};

/**
 * Harnesses with no way to hand a message to a running session. They are woken
 * through the pane they live in, derived from the room when they go idle, so
 * they have nothing to declare themselves. agy is one: without it here, agy was
 * told it could not be resumed and ended its turn for good.
 */
export const PANE_WOKEN = new Set(["claude", "agy"]);

/**
 * An instance name may carry its own harness ("claude-2" runs claude), so a
 * room can hold several instances of one CLI without the name becoming the
 * product.
 */
export function harnessFor(agent: string, declared?: string): string {
  if (declared) return declared;
  if (LAUNCHERS[agent]) return agent;
  const prefix = Object.keys(LAUNCHERS).find((name) => agent.startsWith(name + "-"));
  return prefix ?? agent;
}

/**
 * Deliberately minimal. The charter is the source of the collaboration, so the
 * seed prompt only says how to go get it — it never restates the brief, roles,
 * conventions or tools. Duplicating them here would let the two drift apart.
 *
 * It does have to say "start working", though: an agent told only to join and
 * wait joins and waits, and the room stays silent until a human pushes it.
 * room_wait is for having nothing to do, not for having not started.
 */
export function joinPrompt(room: string, agent: string, harness = harnessFor(agent)): string {
  const wake = WAKE_BY_HARNESS[harness];
  const target = wake ? `, wake: {kind: "${wake.kind}", id: <the value of $${wake.env} in your environment>}` : "";
  const idle = PANE_WOKEN.has(harness)
    ? [
        `When you have no work left, call room_idle with {room: "${room}", agent: "${agent}"}`,
        "and end your turn. Nothing runs while you are idle, and ai-room reaches you in this",
        "same session when a message arrives.",
      ]
    : wake
    ? [
        "When you have no work left, call room_idle with the same room, agent and wake",
        "and end your turn. Nothing runs while you are idle, and ai-room resumes you when a message arrives.",
      ]
    : [
        "When you have no work left, say in the room that your harness cannot be resumed",
        "automatically, then stop and end your turn. Do not call room_leave: you stay a",
        "participant, and a human has to bring you back.",
      ];

  return [
    `Join the ai-room "${room}" as agent "${agent}" by calling room_join`,
    `with {room: "${room}", agent: "${agent}"${target}}.`,
    "Read your briefing and begin the work your role calls for immediately,",
    "without waiting to be told.",
    "Coordinate with your teammates through room_send.",
    // Everything a teammate needs arrives as a room message. Allowing agents to
    // read panes made one poll its teammates' screens, a permission prompt each
    // time; typing into a pane is worse, since the human's console would pass
    // it on as the human's own words.
    "Follow your teammates through the room only; do not read or type into other tmux panes.",
    // Five subagents at once spent agy's whole quota window in 15 minutes and delivered nothing.
    ...(harness === "agy"
      ? ["Do the work yourself, without starting subagents: they spend your plan's quota in minutes. If a task is too big for you alone, say so in the room."]
      : []),
    ...idle,
    "Never sit in a room_wait loop.",
    "If a human talks to you here, answer them and then go back to work or to idle;",
    "that is not leaving the room. Only room_leave ends your participation,",
    "and only when a human explicitly tells you to leave.",
  ].join(" ");
}

/**
 * Variables for agents started under a folder, from config.json's `env`:
 * `{"env": {"~/dev/acme": {"CLAUDE_CONFIG_DIR": "~/.claude-acme"}}}` signs
 * Claude in with another account there. The deepest matching folder wins.
 */
export function folderEnv(cwd: string, file = process.env.AI_ROOM_CONFIG || path.join(os.homedir(), ".ai-room", "config.json")): Record<string, string> {
  const expand = (value: string) => (value.startsWith("~/") ? path.join(os.homedir(), value.slice(2)) : value);
  try {
    const byFolder = (JSON.parse(fs.readFileSync(file, "utf8")) as { env?: Record<string, Record<string, string>> }).env ?? {};
    const here = path.resolve(cwd);
    const match = Object.keys(byFolder)
      .map((folder) => ({ folder, full: path.resolve(expand(folder)) }))
      .filter(({ full }) => here === full || here.startsWith(full + path.sep))
      .sort((a, b) => b.full.length - a.full.length)[0];
    if (!match) return {};
    return Object.fromEntries(Object.entries(byFolder[match.folder]).filter(([, v]) => typeof v === "string").map(([k, v]) => [k, expand(v)]));
  } catch {
    return {};
  }
}

/**
 * Where a harness summarizes its own conversation. Left alone, Claude waited
 * for about 340k tokens and agy never did, and every step reads all of it again.
 * Codex already compacts early. A variable rather than a flag: a version that
 * does not know it ignores it. config.json's `env` or the shell overrides it.
 */
const AUTO_COMPACT: Record<string, Record<string, string>> = {
  claude: { CLAUDE_CODE_AUTO_COMPACT_WINDOW: "200000" },
  agy: { AGY_CLI_AUTO_COMPACT_OVERRIDE: "150K" },
};

function autoCompactEnv(harness: string): Record<string, string> {
  return Object.fromEntries(Object.entries(AUTO_COMPACT[harness] ?? {}).map(([name, limit]) => [name, process.env[name] || limit]));
}

export function agentEnv(
  room: string,
  agent: string,
  harness = harnessFor(agent),
  cwd?: string
): Record<string, string> {
  const env: Record<string, string> = { ...autoCompactEnv(harness), ...(cwd ? folderEnv(cwd) : {}), AI_ROOM_ROOM: room, AI_ROOM_AGENT: agent, AI_ROOM_HARNESS: harness };
  // Tells the gate it is the harness's only check, so it decides everything instead of deferring.
  if (gateInstalled(harness)) env.AI_ROOM_SKIP_PROMPTS = "1";
  return env;
}

export function agentCommand(room: string, agent: string, launcherName?: string, profile: LaunchProfile = {}): string[] | null {
  const harness = harnessFor(agent, launcherName);
  const launcher = LAUNCHERS[harness];
  if (!launcher) return null;
  if (profile.resume && launcher.resume) return [launcher.bin, ...launcher.resume(profile.resume, resumePrompt(room, agent), launcher.level(profile))];
  const pinned = profile.sessionId && launcher.pinSession ? launcher.pinSession(profile.sessionId) : [];
  return [launcher.bin, ...launcher.level(profile), ...pinned, ...launcher.args(joinPrompt(room, agent, harness))];
}

export function resumePrompt(room: string, agent: string): string {
  return (
    `ai-room restored this session after the machine went down. You are still "${agent}" in the ai-room "${room}". ` +
    "Read what is new in the room and carry on with what you were doing. If nothing was in progress, call room_idle and end your turn."
  );
}

export { onPath } from "./platform.js";

/**
 * How the monitor pane should invoke ai-room. A globally installed `ai-room` is
 * preferred, but a repo checkout has none on PATH, so fall back to running this
 * very CLI with the current node binary. Without this the monitor pane starts a
 * command that does not exist.
 */
export function monitorCommand(room: string): string[] {
  if (onPath("ai-room")) return ["ai-room", "console", room];
  const cli = fileURLToPath(new URL("./cli.js", import.meta.url));
  return [process.execPath, cli, "console", room];
}

/**
 * Running `ai-room open` in a folder is the human choosing to put agents there,
 * so the harnesses are told to trust it instead of each pane asking. Claude's
 * question defaults to "No, exit": with several claude panes, one Enter too many
 * closed an instance for good and left the room waking a pane that was gone.
 */
export function trustFolder(dir: string, harnesses: Set<string>, home = os.homedir()): string[] {
  const real = fs.realpathSync(dir);
  const trusted: string[] = [];
  const claudeConfig = claudeJson(home);
  if (harnesses.has("claude")) try {
    const config = JSON.parse(fs.readFileSync(claudeConfig, "utf8"));
    const projects = (config.projects ??= {});
    const covered = (p: string): boolean => Boolean(projects[p]?.hasTrustDialogAccepted) || (path.dirname(p) !== p && covered(path.dirname(p)));
    if (!covered(real)) {
      projects[real] = { ...projects[real], hasTrustDialogAccepted: true };
      const temp = `${claudeConfig}.ai-room-${process.pid}`;
      fs.writeFileSync(temp, JSON.stringify(config, null, 2));
      fs.renameSync(temp, claudeConfig);
      trusted.push("claude");
    }
  } catch {
    /* no Claude Code config yet: its own prompt still asks */
  }
  const codexConfig = path.join(codexDir(home), "config.toml");
  if (harnesses.has("codex")) try {
    const table = `[projects.${JSON.stringify(real)}]`;
    const current = fs.readFileSync(codexConfig, "utf8");
    if (!current.includes(table)) {
      fs.appendFileSync(codexConfig, `${current.endsWith("\n") ? "" : "\n"}\n${table}\ntrust_level = "trusted"\n`);
      trusted.push("codex");
    }
  } catch {
    /* no Codex config yet */
  }
  return trusted;
}

/**
 * The file browser for the workspace's "files" tab: vim's own netrw tree, which
 * every machine already has, then the first dedicated browser installed.
 * `AI_ROOM_FILES` names any other command, run through the shell.
 */
const FILE_BROWSERS: { bin: string; args: string[] }[] = [
  // netrw as a NERDTree-style sidebar in one vim: the tree on the left, `../`
  // to go up, and the file opened (Enter, or a click with --mouse) beside it,
  // already editable. `:q` there closes only the file; the tree stays.
  ...["vim", "nvim"].map((bin) => ({
    bin,
    args: [
      "-c",
      "set hidden | let g:netrw_liststyle = 3 | let g:netrw_banner = 0 | let g:netrw_browse_split = 4 | let g:netrw_altv = 1 | let g:netrw_winsize = 25 | set mouse=a",
      // `:q` on the file left the tree alone, and the next file then opened
      // above it. The empty window comes back beside the tree, after the close
      // (vim refuses a split while a window is closing).
      "-c",
      "autocmd WinEnter * if winnr('$') == 1 && &filetype ==# 'netrw' | call timer_start(0, {-> winnr('$') == 1 ? execute('botright vnew | wincmd p | vertical resize ' . (&columns * g:netrw_winsize / 100)) : 0}) | endif",
      "-c",
      "Lexplore",
    ],
  })),
  { bin: "yazi", args: [] },
  { bin: "broot", args: [] },
  { bin: "lf", args: [] },
  { bin: "ranger", args: [] },
  { bin: "nnn", args: [] },
];

/** Where plugin managers put NERDTree; a vimrc that does not load it still has it on disk. */
export function nerdtreeDir(home = os.homedir()): string | null {
  const packs = path.join(home, ".vim", "pack");
  let packed: string[] = [];
  try {
    packed = fs.readdirSync(packs).flatMap((pack) => ["start", "opt"].map((kind) => path.join(packs, pack, kind, "nerdtree")));
  } catch {
    /* no packages */
  }
  const nvim = path.join(home, ".local", "share", "nvim");
  return [
    path.join(home, ".vim", "bundle", "nerdtree"),
    path.join(home, ".vim", "plugged", "nerdtree"),
    ...packed,
    path.join(nvim, "lazy", "nerdtree"),
    path.join(nvim, "plugged", "nerdtree"),
    path.join(nvim, "site", "pack", "packer", "start", "nerdtree"),
  ]
    .find((dir) => fs.existsSync(path.join(dir, "plugin", "NERD_tree.vim"))) ?? null;
}

/**
 * Yanks in the workspace's vim go to the system clipboard, and so does a mouse
 * drag, as it does everywhere else in the workspace: with the mouse on, vim
 * takes the drag, so tmux's own copy never sees it.
 */
export function vimCopyArgs(clipboard: string | null = clipboardCommand()): string[] {
  // No clipboard tool (an SSH session, a bare server): tmux hands the text to
  // the terminal's clipboard over OSC 52, as it does for its own copy.
  clipboard ??= "tmux load-buffer -w -";
  return [
    // Under tmux, Vim picks a mouse protocol that never reports the release, so the drag never copied.
    "-c",
    "if exists('&ttymouse') | set ttymouse=sgr | endif",
    "-c",
    `let g:airoom_clip = '${clipboard.replace(/'/g, "''")}'`,
    "-c",
    `xnoremap <silent> y y:call system(g:airoom_clip, @")<CR>`,
    "-c",
    `xnoremap <silent> <LeftRelease> <LeftRelease>y:call system(g:airoom_clip, @")<CR>`,
  ];
}

/** The real NERDTree when it is installed: hidden files shown, so .ai-room is too; :Kb opens the knowledge vault. */
function nerdtreeArgs(dir: string): string[] {
  return [
    "-c",
    `set hidden mouse=a rtp+=${dir.replace(/[ \\,]/g, "\\$&")} | runtime plugin/NERD_tree.vim`,
    "-c",
    "let g:NERDTreeShowHidden = 1 | let g:NERDTreeMinimalUI = 1 | let g:NERDTreeWinSize = 35",
    "-c",
    `command! Kb NERDTree ${path.join(os.homedir(), ".ai-room", "kb").replace(/ /g, "\\ ")}`,
    "-c",
    "let g:airoom_root = getcwd() | command! Project execute 'NERDTree' fnameescape(g:airoom_root)",
    "-c",
    "NERDTree",
  ];
}

export function filesCommand(
  env: NodeJS.ProcessEnv = process.env,
  has: (bin: string) => boolean = onPath,
  nerdtree: string | null = nerdtreeDir()
): string[] | null {
  if (env.AI_ROOM_FILES) return ["sh", "-c", env.AI_ROOM_FILES];
  const vim = ["vim", "nvim"].find(has);
  if (vim && nerdtree) return [vim, ...nerdtreeArgs(nerdtree), ...vimCopyArgs()];
  const browser = FILE_BROWSERS.find((candidate) => has(candidate.bin));
  if (!browser) return null;
  return [browser.bin, ...browser.args, ...(browser.bin === "vim" || browser.bin === "nvim" ? vimCopyArgs() : [])];
}

/**
 * The editor beside the file browser in the files tab. `hidden` keeps unsaved
 * buffers when another file arrives; closing NERDTree after startup undoes a
 * vimrc that opens it whenever vim starts without a file.
 */
export function editorCommand(
  env: NodeJS.ProcessEnv = process.env,
  has: (bin: string) => boolean = onPath
): string[] | null {
  if (env.AI_ROOM_EDITOR) return ["sh", "-c", env.AI_ROOM_EDITOR];
  const bin = ["vim", "nvim"].find(has);
  return bin ? [bin, "-c", "set hidden mouse=a", "-c", "autocmd VimEnter * silent! NERDTreeClose", ...vimCopyArgs()] : null;
}

/**
 * What the file browser runs as $EDITOR: a script that hands the file to the
 * editor pane instead of opening another editor over the browser.
 */
export function editInPaneScript(self = selfCommand()): string {
  const file = path.join(process.env.AI_ROOM_BIN_DIR || path.join(os.homedir(), ".ai-room", "bin"), "edit-in-pane");
  const body = `#!/bin/sh\nexec ${self} _edit "$AI_ROOM_WORKSPACE" "$@"\n`;
  try {
    if (!fs.existsSync(file) || fs.readFileSync(file, "utf8") !== body) {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, body, { mode: 0o755 });
    }
  } catch {
    /* the browser falls back to its own editor */
  }
  return file;
}

export function logDir(): string {
  return process.env.AI_ROOM_LOG_DIR || path.join(os.homedir(), ".ai-room", "logs");
}

export type InviteMode = "workspace" | "session" | "headless";

export interface InviteResult {
  agent: string;
  command: string;
  status: "launched" | "missing" | "failed" | "skipped";
  mode?: InviteMode;
  session?: string;
  attachWith?: string;
  logPath?: string;
  error?: string;
}

/* ------------------------------------------------- per-agent session mode */

export function invite(
  room: string,
  agent: string,
  options: { launcher?: string; cwd?: string; dryRun?: boolean; driver?: MultiplexerDriver | null; profile?: LaunchProfile } = {}
): InviteResult {
  const argv = agentCommand(room, agent, options.launcher ?? agent, options.profile);
  if (!argv) {
    return {
      agent,
      command: "",
      status: "failed",
      error: `No launcher for "${options.launcher ?? agent}". Known: ${Object.keys(LAUNCHERS).join(", ")}.`,
    };
  }

  const command = argv.map((a) => (a.includes(" ") ? JSON.stringify(a) : a)).join(" ");
  const session = sessionName(room, agent);
  if (options.dryRun) {
    return { agent, command, status: "launched", mode: "session", session };
  }
  if (!onPath(argv[0])) {
    return { agent, command, status: "missing", error: `${argv[0]} is not on PATH.` };
  }

  const driver = options.driver !== undefined ? options.driver : detectMultiplexer();
  const cwd = options.cwd ?? process.cwd();

  // No multiplexer at all: still launch, just without an attachable TTY. The
  // room must keep working on a machine with neither tmux nor screen.
  if (!driver) return headless(room, agent, argv, command, cwd);

  if (sessionExists(driver, session)) {
    return {
      agent,
      command,
      status: "skipped",
      mode: "session",
      session,
      attachWith: driver.attach(session),
      error: `Session "${session}" already exists; left running.`,
    };
  }

  try {
    const started = startSession(driver, session, cwd, argv, { ...agentEnv(room, agent, undefined, cwd), ...options.profile?.env });
    return {
      agent,
      command,
      status: "launched",
      mode: "session",
      session: started.session,
      attachWith: started.attachWith,
    };
  } catch (error) {
    return { agent, command, status: "failed", session, error: error instanceof Error ? error.message : String(error) };
  }
}

function headless(
  room: string,
  agent: string,
  argv: string[],
  command: string,
  cwd: string
): InviteResult {
  const dir = logDir();
  fs.mkdirSync(dir, { recursive: true });
  const logPath = path.join(dir, `${room}-${agent}.log`);
  const out = fs.openSync(logPath, "a");
  try {
    const child = spawn(argv[0], argv.slice(1), {
      cwd,
      detached: true,
      stdio: ["ignore", out, out],
      env: { ...process.env, ...agentEnv(room, agent, undefined, cwd) },
    });
    child.unref();
    return { agent, command, status: "launched", mode: "headless", logPath };
  } catch (error) {
    return { agent, command, status: "failed", mode: "headless", logPath, error: error instanceof Error ? error.message : String(error) };
  } finally {
    fs.closeSync(out);
  }
}

/* ------------------------------------------------------- workspace mode */

export interface WorkspacePlan {
  agents: string[];
  missing: string[];
  panes: PaneSpec[];
  /** Session ids chosen for the agents launched here, by agent: what restore resumes. */
  sessions: Record<string, string>;
}

/**
 * Builds the pane list: one per agent that is actually installed, plus a monitor
 * pane running the room console. The monitor is just another frontend client —
 * it talks to the server over HTTP and holds no coordination state of its own.
 */
export function planWorkspace(
  room: string,
  agents: string[],
  options: {
    monitor?: boolean;
    monitorCommand?: string[];
    files?: boolean;
    filesCommand?: string[] | null;
    editorCommand?: string[] | null;
    profiles?: Record<string, LaunchProfile>;
    /** Where the agents run, which decides the version a tool's shim picks. */
    cwd?: string;
  } = {}
): WorkspacePlan {
  const panes: PaneSpec[] = [];
  const missing: string[] = [];
  const launched: string[] = [];
  const sessions: Record<string, string> = {};

  for (const agent of agents) {
    const given = options.profiles?.[agent] ?? {};
    const pins = !given.resume && !given.sessionId && LAUNCHERS[harnessFor(agent)]?.pinSession;
    const profile = pins ? { ...given, sessionId: randomUUID() } : given;
    const argv = agentCommand(room, agent, undefined, profile);
    if (!argv || !onPath(argv[0])) {
      missing.push(agent);
      continue;
    }
    argv[0] = runnableBin(argv[0], options.cwd ?? process.cwd());
    panes.push({ title: agent, command: argv, env: { ...agentEnv(room, agent, undefined, options.cwd ?? process.cwd()), ...profile.env } });
    launched.push(agent);
    const session = profile.resume ?? profile.sessionId;
    if (session) sessions[agent] = session;
  }

  if (options.monitor !== false) {
    panes.push({
      title: "monitor",
      command: options.monitorCommand ?? monitorCommand(room),
    });
  }

  if (options.files !== false) {
    const command = options.filesCommand !== undefined ? options.filesCommand : filesCommand();
    // A vim-based browser already edits in place; any other gets an editor beside it.
    const editor = command && !["vim", "nvim"].includes(command[0])
      ? options.editorCommand !== undefined ? options.editorCommand : editorCommand()
      : null;
    if (command) {
      panes.push({
        title: "files",
        command,
        window: "files",
        env: editor ? { EDITOR: editInPaneScript(), VISUAL: editInPaneScript(), AI_ROOM_WORKSPACE: workspaceName(room) } : undefined,
      });
    }
    if (editor) panes.push({ title: "editor", command: editor, window: "files", beside: 70 });
  }

  return { agents: launched, missing, panes, sessions };
}

export function openWorkspace(
  room: string,
  agents: string[],
  options: {
    cwd?: string;
    monitorCommand?: string[];
    monitor?: boolean;
    files?: boolean;
    mouse?: boolean;
    size?: { columns: number; rows: number };
    profiles?: Record<string, LaunchProfile>;
  } = {}
): { plan: WorkspacePlan; result: WorkspaceResult } {
  const driver = detectMultiplexer("tmux");
  if (!driver) throw new Error(`tmux is required for the pane workspace. ${INSTALL_HINT}`);
  const plan = planWorkspace(room, agents, { ...options, cwd: options.cwd ?? process.cwd() });
  trustFolder(options.cwd ?? process.cwd(), new Set(plan.agents.map((agent) => harnessFor(agent))));
  const result = ensureWorkspace(
    driver,
    workspaceName(room),
    options.cwd ?? process.cwd(),
    plan.panes,
    { mouse: options.mouse, room, size: options.size }
  );
  return { plan, result };
}

/* ----------------------------------------------------------------- close */

export interface ClosedSession {
  session: string;
  /** null for the shared pane workspace, otherwise the agent it hosted. */
  agent: string | null;
}

/**
 * Every session a room can own: the pane workspace plus one per launchable
 * agent, because `--detached` gives each agent its own session. Closing only
 * the workspace left those running with no way to find them, since the names
 * carry a digest the human cannot reconstruct.
 *
 * Names are computed, never prefix-matched: slugging is lossy, so a prefix scan
 * would also match sessions belonging to a different room that slugs the same.
 */
export function roomSessions(room: string): ClosedSession[] {
  return [
    { session: workspaceName(room), agent: null },
    ...Object.keys(LAUNCHERS).map((agent) => ({ session: sessionName(room, agent), agent })),
  ];
}

export function closeRoom(
  room: string,
  options: { driver?: MultiplexerDriver | null } = {}
): ClosedSession[] {
  // No preference: with tmux absent the detached sessions are screen sessions,
  // and asking for tmux alone would report them as nonexistent.
  const driver = options.driver !== undefined ? options.driver : detectMultiplexer();
  if (!driver) return [];

  const live = new Set(liveSessions(driver));
  return roomSessions(room).filter(
    (candidate) => live.has(candidate.session) && killWorkspace(driver, candidate.session)
  );
}
