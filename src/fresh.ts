import type Database from "better-sqlite3";
import { harnessFor, joinPrompt, LAUNCHERS } from "./invite.js";
import { readPane } from "./live.js";
import { whenBack } from "./quota.js";
import { paneForAgent, paneText, pasteIntoPane, typeCommand, workspaceName } from "./session.js";
import { outOfQuota, roomLeads, roomSend, roomSetStatus, roomSummary, roomWho } from "./store.js";

/**
 * Gives an agent an empty context without losing the work: the room keeps the
 * messages and the summary, and the new conversation starts by reading them.
 */

/** A rejoining agent reads what came after the summary; more than this and the summary is too old to start from. */
export const FRESH_UNSUMMARIZED = 20;
const SETTLE_MS = 15_000;

export interface FreshResult {
  ok: boolean;
  detail: string;
  /** A message went to the room and someone has to be woken for it. */
  asked?: boolean;
}

export interface FreshPane {
  text: () => string | null;
  clear: () => Promise<{ ok: boolean; error?: string }>;
  paste: (text: string) => { ok: boolean; error?: string };
  wait: (ms: number) => Promise<void>;
}

function tmuxPane(room: string, agent: string): FreshPane | null {
  const session = workspaceName(room);
  const pane = paneForAgent(session, agent);
  return pane
    ? {
        text: () => paneText(session, agent),
        clear: () => typeCommand(pane, "/clear"),
        paste: (text) => pasteIntoPane(pane, text),
        wait: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
      }
    : null;
}

export function freshPrompt(room: string, agent: string, harness = harnessFor(agent)): string {
  return (
    "The human cleared your conversation to save tokens; the work goes on. " +
    joinPrompt(room, agent, harness) +
    " The `summary` room_join answers is where you left off: continue from it, and if nothing is yours to do, go idle."
  );
}

export async function freshAgent(
  db: Database.Database,
  room: string,
  agent: string,
  options: { force?: boolean; pane?: FreshPane | null } = {}
): Promise<FreshResult> {
  const who = roomWho(db, { room }).find((participant) => participant.agent === agent && participant.active);
  const harness = who?.harness ?? harnessFor(agent);
  if (!who || !LAUNCHERS[harness]) return { ok: false, detail: `no agent "${agent}" in this room` };
  const pane = options.pane === undefined ? tmuxPane(room, agent) : options.pane;
  if (!pane) return { ok: false, detail: `${agent} has no pane in this workspace` };
  const until = outOfQuota(db, room, agent);
  if (until) return { ok: false, detail: `${agent} is out of quota until ${whenBack(until)}: it could not read the room again` };
  const state = readPane(pane.text() ?? "").state;
  if (state === "asking") return { ok: false, detail: `${agent} is waiting on a question in its pane; answer it first` };
  if (state === "working" || who.status !== "idle") return { ok: false, detail: `${agent} is in the middle of something; try again when it is idle` };

  if (!options.force) {
    const summary = roomSummary(db, room);
    const after = db
      .prepare(`SELECT COUNT(*) as n FROM messages WHERE room = ? AND id > ? AND agent NOT IN ('github', 'ai-room')`)
      .get(room, summary?.throughMessageId ?? 0) as { n: number };
    if (after.n > FRESH_UNSUMMARIZED) {
      const keeper = [...roomLeads(db, room)][0] ?? agent;
      roomSend(db, {
        room,
        agent: "ai-room",
        to: [keeper],
        message: `The human wants to clear ${agent}'s context. Bring the room's summary up to date with room_summary first: where each task stands, decisions and why, next steps, and what ${agent} knows that is written nowhere else. Then go idle.`,
      });
      const why = summary ? `the summary is ${after.n} messages behind` : "this room has no summary yet";
      return { ok: false, asked: true, detail: `${why}; asked ${keeper} to write it. Run /fresh ${agent} again once it is idle, or /fresh ${agent} now to skip this` };
    }
  }

  const before = pane.text();
  const cleared = await pane.clear();
  if (!cleared.ok) return { ok: false, detail: cleared.error ?? "could not type into the pane" };
  // Nothing may wake it between the two steps: the new conversation does not know the room yet.
  roomSetStatus(db, { room, agent, status: "working", detail: "starting a fresh conversation" });
  db.prepare(`UPDATE participants SET compact_tried = 0 WHERE room = ? AND agent = ?`).run(room, agent);
  let last = before;
  for (let waited = 0; waited < SETTLE_MS; waited += 1_000) {
    await pane.wait(1_000);
    const now = pane.text();
    if (now !== before && now === last) break;
    last = now;
  }
  const sent = pane.paste(freshPrompt(room, agent, harness));
  return sent.ok
    ? { ok: true, detail: `${agent} starts over with an empty context and reads the room's summary` }
    : { ok: false, detail: `${agent} was cleared, but not told to come back: ${sent.error}. Type in its pane: join the ai-room ${room} as ${agent}` };
}
