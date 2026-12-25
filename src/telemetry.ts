import type Database from "better-sqlite3";
import { GITHUB_AGENT } from "./prwatch.js";

export interface RoomTelemetry {
  room: string;
  messages: number;
  prsOpen: number;
  prsMerged: number;
  ciRed: number;
  approvalsWaiting: number;
  questionsAsked: number;
  lastActivity: number;
}

export interface Telemetry {
  since: number;
  rooms: RoomTelemetry[];
  prs: { open: number; merged: number; closed: number; ciRed: number; medianHoursToMerge: number | null; stuck: { pr: string; room: string; hours: number }[] };
  approvals: { total: number; byHuman: number; byLead: number; byMandate: number; denied: number; waiting: number; medianHumanWaitMinutes: number | null };
  questions: { asked: number; closedByDeadline: number };
  agents: { agent: string; messages: number; approvalsAsked: number }[];
}

const median = (values: number[]): number | null => {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
};

const PR_LABEL = /^(\S+#\d+) is (MERGED|CLOSED)/;

export function telemetry(db: Database.Database, sinceMs: number, now = Date.now()): Telemetry {
  const since = now - sinceMs;
  const github = db
    .prepare("SELECT room, content, created_at FROM messages WHERE agent = ? AND created_at > ? ORDER BY id")
    .all(GITHUB_AGENT, since) as { room: string; content: string; created_at: number }[];

  const firstSeen = new Map<string, number>();
  const ended = new Map<string, { room: string; state: string; at: number }>();
  const redByRoom = new Map<string, number>();
  for (const m of github) {
    const label = m.content.match(/^(\S+#\d+)/)?.[1];
    if (label && !firstSeen.has(label)) firstSeen.set(label, m.created_at);
    const end = m.content.match(PR_LABEL);
    if (end) ended.set(end[1], { room: m.room, state: end[2], at: m.created_at });
    // Each message repeats the failing checks as a next step; only the change line marks a new red run.
    const count = (text: string) => m.content.split(text).length - 1;
    if (count("CI failing:") > count("Read the log")) redByRoom.set(m.room, (redByRoom.get(m.room) ?? 0) + 1);
  }
  const merged = [...ended].filter(([, e]) => e.state === "MERGED");
  const watches = db.prepare("SELECT room, repo, number, created_at FROM pr_watches").all() as { room: string; repo: string; number: number; created_at: number }[];

  const approvals = db
    .prepare("SELECT room, agent, status, decided_by, created_at, decided_at FROM approvals WHERE created_at > ?")
    .all(since) as { room: string; agent: string; status: string; decided_by: string | null; created_at: number; decided_at: number | null }[];
  const humanDecided = approvals.filter((a) => a.decided_by === "human" && a.decided_at);

  const asked = db
    .prepare("SELECT room, COUNT(*) AS n FROM messages WHERE created_at > ? AND agent != 'human' AND content LIKE '%[FOR YOU #%' AND (if_no_answer IS NOT NULL OR content LIKE '%?%') GROUP BY room")
    .all(since) as { room: string; n: number }[];
  const askedByRoom = new Map(asked.map((a) => [a.room, a.n]));
  const closedByDeadline = (db
    .prepare("SELECT COUNT(*) AS n FROM messages WHERE created_at > ? AND agent = 'ai-room' AND content LIKE '[CLOSED #%'")
    .get(since) as { n: number }).n;

  const roomRows = db
    .prepare("SELECT room, COUNT(*) AS messages, MAX(created_at) AS last FROM messages WHERE created_at > ? GROUP BY room ORDER BY last DESC")
    .all(since) as { room: string; messages: number; last: number }[];
  const rooms = roomRows.map((r) => ({
    room: r.room,
    messages: r.messages,
    prsOpen: watches.filter((w) => w.room === r.room).length,
    prsMerged: merged.filter(([, e]) => e.room === r.room).length,
    ciRed: redByRoom.get(r.room) ?? 0,
    approvalsWaiting: approvals.filter((a) => a.room === r.room && a.status === "pending").length,
    questionsAsked: askedByRoom.get(r.room) ?? 0,
    lastActivity: r.last,
  }));

  const agents = db
    .prepare("SELECT agent, COUNT(*) AS messages FROM messages WHERE created_at > ? AND agent NOT IN ('human', 'ai-room', ?) GROUP BY agent ORDER BY messages DESC")
    .all(since, GITHUB_AGENT) as { agent: string; messages: number }[];

  return {
    since,
    rooms,
    prs: {
      open: watches.length,
      merged: merged.length,
      closed: ended.size - merged.length,
      ciRed: [...redByRoom.values()].reduce((sum, n) => sum + n, 0),
      medianHoursToMerge: median(merged.map(([label, e]) => (e.at - (firstSeen.get(label) ?? e.at)) / 3_600_000)),
      stuck: watches
        .map((w) => ({ pr: `${w.repo}#${w.number}`, room: w.room, hours: (now - w.created_at) / 3_600_000 }))
        .filter((w) => w.hours > 24)
        .sort((a, b) => b.hours - a.hours),
    },
    approvals: {
      total: approvals.length,
      byHuman: humanDecided.length,
      byLead: approvals.filter((a) => a.decided_by && !["human", "mandate"].includes(a.decided_by)).length,
      byMandate: approvals.filter((a) => a.decided_by === "mandate").length,
      denied: approvals.filter((a) => a.status === "denied").length,
      waiting: approvals.filter((a) => a.status === "pending").length,
      medianHumanWaitMinutes: median(humanDecided.map((a) => (a.decided_at! - a.created_at) / 60_000)),
    },
    questions: { asked: asked.reduce((sum, a) => sum + a.n, 0), closedByDeadline },
    agents: agents.map((a) => ({ ...a, approvalsAsked: approvals.filter((x) => x.agent === a.agent).length })),
  };
}

const hours = (h: number | null) => (h === null ? "–" : h < 1 ? `${Math.round(h * 60)}m` : `${Math.round(h)}h`);

export function renderTelemetry(t: Telemetry): string {
  const lines = [
    `Rooms        ${t.rooms.length} active · PRs open ${t.prs.open} · merged ${t.prs.merged} · closed ${t.prs.closed}`,
    `PR to merge  median ${hours(t.prs.medianHoursToMerge)} · red CI ${t.prs.ciRed}`,
    `Approvals    ${t.approvals.total} · human ${t.approvals.byHuman} (median wait ${hours(t.approvals.medianHumanWaitMinutes === null ? null : t.approvals.medianHumanWaitMinutes / 60)}) · lead ${t.approvals.byLead} · mandate ${t.approvals.byMandate} · denied ${t.approvals.denied} · waiting ${t.approvals.waiting}`,
    `Questions    ${t.questions.asked} asked · ${t.questions.closedByDeadline} went ahead on their deadline`,
  ];
  if (t.prs.stuck.length) lines.push("", "Open over a day", ...t.prs.stuck.map((s) => `  ${s.pr}  ${s.room}  ${hours(s.hours)}`));
  lines.push("", "By room", ...t.rooms.map((r) => `  ${r.room}  msgs ${r.messages} · PRs ${r.prsOpen} open/${r.prsMerged} merged · red CI ${r.ciRed} · waiting ${r.approvalsWaiting} · asked ${r.questionsAsked}`));
  lines.push("", "By agent", ...t.agents.map((a) => `  ${a.agent}  msgs ${a.messages} · approvals asked ${a.approvalsAsked}`));
  return lines.join("\n");
}
