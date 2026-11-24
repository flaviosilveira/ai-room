import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type Database from "better-sqlite3";
import { harnessFor, LAUNCHERS, launchProfile, openWorkspace, type LaunchProfile } from "./invite.js";
import { claudeDir, onPath } from "./platform.js";
import { detectMultiplexer, sessionExists, workspaceName } from "./session.js";
import { agentSessions, recordAgentSessions, roomCharter } from "./store.js";

/**
 * Bringing rooms back after the machine went down. SQLite keeps the rooms, but
 * the tmux server and every agent in it died; reopening a room as usual would
 * start agents with no memory of the work. Restore continues each agent's own
 * session instead, and puts every room back in a terminal tab.
 */

const RECENT_MS = 3 * 24 * 60 * 60 * 1000;

export interface RestorePlan {
  room: string;
  cwd: string;
  /** agent → session to continue; agents missing here start fresh. */
  agents: Record<string, string | null>;
}

/** Rooms with agents that were around lately, whose workspace is gone. */
export function roomsToRestore(db: Database.Database, only: string[] = [], now = Date.now()): RestorePlan[] {
  const driver = detectMultiplexer("tmux");
  const rows = db
    .prepare(
      `SELECT room, agent, wake_kind as wakeKind, wake_id as wakeId FROM participants
        WHERE active = 1 AND agent != 'human' AND last_seen_at > ?
        ORDER BY room, agent`
    )
    .all(only.length ? 0 : now - RECENT_MS) as { room: string; agent: string; wakeKind: string | null; wakeId: string | null }[];
  const byRoom = new Map<string, typeof rows>();
  for (const row of rows) if (!only.length || only.includes(row.room)) byRoom.set(row.room, [...(byRoom.get(row.room) ?? []), row]);

  const plans: RestorePlan[] = [];
  for (const [room, participants] of byRoom) {
    const charter = roomCharter(db, room);
    const cwd = charter?.cwd;
    if (!cwd || !fs.existsSync(cwd)) continue;
    if (driver && sessionExists(driver, workspaceName(room))) continue;
    const held = new Set((charter?.roster ?? []).filter((entry) => entry.held).map((entry) => entry.agent));
    const recorded = agentSessions(db, room);
    const agents: Record<string, string | null> = {};
    for (const { agent, wakeKind, wakeId } of participants) {
      if (held.has(agent) || !LAUNCHERS[harnessFor(agent)]) continue;
      const harness = harnessFor(agent);
      agents[agent] =
        harness === "codex"
          ? (wakeKind === "codex-queue" ? wakeId : null) ?? recorded[agent] ?? null
          : harness === "claude"
            ? // A resumed session can carry on under a new id, so the newest transcript beats the id recorded at launch.
              claudeSessionFromTranscripts(cwd, room, agent) ?? recorded[agent] ?? null
            : null;
    }
    if (Object.keys(agents).length) plans.push({ room, cwd, agents });
  }
  return plans;
}

/**
 * Rooms opened before ai-room recorded session ids: the transcript that talks
 * most as this agent in this room is its session.
 */
export function claudeSessionFromTranscripts(cwd: string, room: string, agent: string, now = Date.now()): string | null {
  const dir = path.join(claudeDir(), "projects", cwd.replace(/[^A-Za-z0-9]/g, "-"));
  let files: string[];
  try {
    files = fs.readdirSync(dir).filter((file) => file.endsWith(".jsonl"));
  } catch {
    return null;
  }
  const speaker = /agent\\?"\s*:\s*\\?"([\w.-]+)\\?"/g;
  let best: { id: string; at: number } | null = null;
  for (const file of files) {
    const full = path.join(dir, file);
    const at = fs.statSync(full).mtimeMs;
    if (now - at > 7 * RECENT_MS || (best && at <= best.at)) continue;
    const text = fs.readFileSync(full, "utf8");
    if (!text.includes(room)) continue;
    // Teammates' names show up too; the session is the one where this agent speaks most.
    const counts = new Map<string, number>();
    for (const [, name] of text.matchAll(speaker)) counts.set(name, (counts.get(name) ?? 0) + 1);
    const top = [...counts].filter(([name]) => name !== "human").sort((a, b) => b[1] - a[1])[0];
    if (top?.[0] === agent) best = { id: file.slice(0, -".jsonl".length), at };
  }
  return best?.id ?? null;
}

export function restoreRoom(db: Database.Database, plan: RestorePlan, size?: { columns: number; rows: number }): string[] {
  const roster = roomCharter(db, plan.room)?.roster ?? [];
  const profiles: Record<string, LaunchProfile> = {};
  for (const [agent, session] of Object.entries(plan.agents)) {
    profiles[agent] = { ...launchProfile(roster.find((entry) => entry.agent === agent)), ...(session ? { resume: session } : {}) };
  }
  const { plan: launched } = openWorkspace(plan.room, Object.keys(plan.agents), { cwd: plan.cwd, profiles, size });
  recordAgentSessions(db, plan.room, launched.sessions);
  return launched.agents.map((agent) => `${agent}${plan.agents[agent] ? " (resumed)" : " (new)"}`);
}

/* ------------------------------------------------------------- terminal tabs */

const FIELD = "\u001f";
const RECORD = "\u001e";

const LIST_TABS = `
on run argv
  set out to ""
  tell application "Terminal"
    repeat with w in windows
      set n to 0
      repeat with t in tabs of w
        set n to n + 1
        set h to history of t
        if (length of h) > 20000 then set h to text -20000 thru -1 of h
        set out to out & (id of w) & (ASCII character 31) & n & (ASCII character 31) & (busy of t) & (ASCII character 31) & (tty of t) & (ASCII character 31) & h & (ASCII character 30)
      end repeat
    end repeat
  end tell
  return out
end run`;

const RUN_IN_TAB = `
on run argv
  tell application "Terminal" to do script (item 1 of argv) in tab ((item 3 of argv) as integer) of window id ((item 2 of argv) as integer)
end run`;

const RUN_IN_WINDOW = `
on run argv
  tell application "Terminal"
    do script (item 1 of argv)
    activate
  end tell
end run`;

interface Tab {
  window: string;
  index: string;
  busy: boolean;
  tty: string;
  history: string;
}

function osascript(script: string, args: string[]): { ok: boolean; out: string } {
  const result = spawnSync("osascript", ["-e", script, ...args], { encoding: "utf8" });
  return { ok: result.status === 0, out: result.stdout ?? "" };
}

/** The room whose status line or attach command a tab showed last. */
export function roomInHistory(history: string, rooms: string[]): string | null {
  let found: { room: string; at: number } | null = null;
  for (const room of rooms) {
    const at = Math.max(history.lastIndexOf(`ai-room ${room} `), history.lastIndexOf(`ai-room attach ${room}`));
    if (at >= 0 && (!found || at > found.at)) found = { room, at };
  }
  return found?.room ?? null;
}

function shellQuote(word: string): string {
  return /^[\w@%+=:,./-]+$/.test(word) ? word : `'${word.replace(/'/g, `'\\''`)}'`;
}

function attachLine(room: string): string {
  const cli = onPath("ai-room") ? ["ai-room"] : [process.execPath, new URL("./cli.js", import.meta.url).pathname];
  return [...cli, "attach", room].map(shellQuote).join(" ");
}

/** This process's terminal device, to tell its own tab from the others. */
function ownTty(): string | null {
  const result = spawnSync("tty", [], { stdio: ["inherit", "pipe", "ignore"], encoding: "utf8" });
  return result.status === 0 ? result.stdout.trim() : null;
}

/**
 * Puts each room back in a terminal. On macOS Terminal the tabs it restored
 * after the crash are reused, each for the room it was showing; the rest get
 * windows of their own. Elsewhere the commands are printed.
 */
export function reopenTerminals(rooms: string[]): { reused: string[]; opened: string[]; manual: string[]; here: string | null } {
  const reused: string[] = [];
  const opened: string[] = [];
  if (process.platform !== "darwin" || process.env.TERM_PROGRAM !== "Apple_Terminal") {
    return { reused, opened, manual: rooms.map(attachLine), here: null };
  }
  const listed = osascript(LIST_TABS, []);
  const tabs: Tab[] = listed.ok
    ? listed.out.split(RECORD).filter(Boolean).map((record) => {
        const [window, index, busy, tty, ...history] = record.split(FIELD);
        return { window: window.trim(), index, busy: busy === "true", tty, history: history.join(FIELD) };
      })
    : [];
  const left = new Set(rooms);
  // The tab running this command was showing a room too; it goes back there
  // once this command is done, instead of that room getting a new window.
  const mine = ownTty();
  const own = tabs.find((tab) => mine && tab.tty === mine);
  const here = own ? roomInHistory(own.history, rooms) : null;
  if (here) left.delete(here);
  for (const tab of tabs) {
    // A busy tab is running something, this command included; never type into it.
    if (tab.busy) continue;
    const room = roomInHistory(tab.history, [...left]);
    if (!room) continue;
    if (osascript(RUN_IN_TAB, [attachLine(room), tab.window, tab.index]).ok) {
      left.delete(room);
      reused.push(room);
    }
  }
  for (const room of left) {
    if (osascript(RUN_IN_WINDOW, [attachLine(room)]).ok) opened.push(room);
  }
  return { reused, opened, manual: [...left].filter((room) => !opened.includes(room)).map(attachLine), here };
}

export function homeRelative(dir: string): string {
  return dir.startsWith(os.homedir()) ? `~${dir.slice(os.homedir().length)}` : dir;
}
