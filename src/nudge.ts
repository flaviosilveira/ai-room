import type Database from "better-sqlite3";
import { harnessFor } from "./invite.js";
import { readPane } from "./live.js";
import { pressEscape, pasteIntoPane, workspaceName, type AgentPane } from "./session.js";
import { SILENT_WORKER_MS, advanceCursor, humanOnlyUnread, outOfQuota, unreadCalls } from "./store.js";
import { humanWakeMessage, wakeMessage } from "./wake.js";

export const NUDGE_POLL_MS = 15_000;
/** Time for the ordinary wake to reach the agent first. */
const GRACE_MS = 10_000;
/** The human is in front of the room; a teammate can wait longer. */
const HUMAN_WAITS_MS = 2 * 60_000;

/** What moves on a screen where nothing happens: the elapsed time, and Codex's rotating tips under it. */
const MOVING_LINE = /esc to (interrupt|cancel)|^\s*└/i;
/** Only the end of the screen: a tip that comes or goes scrolls the top by a line. */
const STILL_LINES = 8;
const INTERRUPTED = /\binterrupted\b/i;

export interface NudgeOptions {
  panes: () => Promise<AgentPane[]>;
  paste?: (paneId: string, text: string) => { ok: boolean };
  escape?: (paneId: string) => { ok: boolean };
  settle?: () => Promise<void>;
  now?: () => number;
}

interface Row {
  room: string;
  agent: string;
  harness: string | null;
  status: string;
}

/**
 * Brings back agents that the ordinary wake cannot, going by what their pane
 * shows and not by the status they last declared:
 *
 * - One whose turn was cut with Esc still says it is working, and Codex holds
 *   its queue after an interruption, so nothing the human wrote reached it.
 * - Codex waits for long commands inside one call and reads nothing until it
 *   returns. Esc ends the wait; the commands it started keep running.
 */
export class Nudger {
  private readonly seen = new Map<string, { text: string; state: string; since: number }>();
  private readonly nudged = new Map<string, number>();
  private readonly now: () => number;

  constructor(private readonly db: Database.Database, private readonly options: NudgeOptions) {
    this.now = options.now ?? Date.now;
  }

  async check(): Promise<string[]> {
    const panes = await this.options.panes();
    const now = this.now();
    const rows = this.db.prepare("SELECT room, agent, harness, status FROM participants WHERE active = 1").all() as Row[];
    const byPane = new Map(rows.map((row) => [`${workspaceName(row.room)} ${row.agent}`, row]));
    const done: string[] = [];
    for (const pane of panes) {
      const key = `${pane.session} ${pane.agent}`;
      const row = byPane.get(key);
      if (!row || !pane.paneId) continue;
      const { state } = readPane(pane.text);
      const text = pane.text.split("\n").filter((line) => line.trim() && !MOVING_LINE.test(line)).slice(-STILL_LINES).join("\n");
      const before = this.seen.get(key);
      const since = before && before.text === text && before.state === state ? before.since : now;
      this.seen.set(key, { text, state, since });

      if (pane.inUse || state === "asking" || since === now || outOfQuota(this.db, row.room, row.agent, now)) continue;
      const calls = unreadCalls(this.db, row.room, row.agent);
      const newest = calls.messages.at(-1)?.id ?? 0;
      if (newest <= (this.nudged.get(key) ?? 0)) continue;

      const waiting = (origin: "human" | "any", ms: number) =>
        calls.messages.some((m) => (origin === "any" ? m.recipients : m.origin === "human") && now - m.createdAt >= ms);
      const still = now - since;
      const stuck =
        state === "working" &&
        (row.harness ?? harnessFor(row.agent)) === "codex" &&
        ((still >= HUMAN_WAITS_MS && waiting("human", HUMAN_WAITS_MS)) || (still >= SILENT_WORKER_MS && waiting("any", SILENT_WORKER_MS)));
      // Whoever pressed Esc meant it: only the human's words undo that.
      const stopped = state === "quiet" && (waiting("human", GRACE_MS) || (!INTERRUPTED.test(pane.text) && waiting("any", GRACE_MS)));
      if (!stuck && !stopped) continue;

      this.nudged.set(key, newest);
      if (stuck) {
        if (!(this.options.escape ?? pressEscape)(pane.paneId).ok) continue;
        await (this.options.settle ?? (() => new Promise<void>((resolve) => setTimeout(resolve, 2_000))))();
      }
      const human = humanOnlyUnread(this.db, row.room, row.agent, calls.cursor);
      const notice =
        (human ? humanWakeMessage(row.room, human.texts) : wakeMessage(row.room, row.agent, calls.unread)) +
        (stuck
          ? " You were waiting inside a command, where no message reaches you, so that wait was cut; the commands you started keep running. " +
            "Do not wait like that again: leave them running, call room_idle and end your turn."
          : "");
      if (!(this.options.paste ?? pasteIntoPane)(pane.paneId, notice).ok) {
        this.nudged.delete(key);
        continue;
      }
      if (human) advanceCursor(this.db, row.room, row.agent, human.upToId);
      done.push(`${row.room}/${row.agent}: ${stuck ? "wait cut" : "brought back"}`);
    }
    return done;
  }
}
