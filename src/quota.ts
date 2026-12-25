import { execFile } from "node:child_process";
import os from "node:os";
import path from "node:path";
import type Database from "better-sqlite3";
import { harnessFor } from "./invite.js";
import { readPane } from "./live.js";
import { typeCommand, workspaceName, type AgentPane } from "./session.js";
import { idleParticipantsWithUnread, outOfQuota, paneWakeId, roomLeads, roomSend } from "./store.js";
import { codexPlan, recentContexts, type ContextSize, type PlanReading } from "./usage.js";

/**
 * A plan that runs out stops an agent without a word: the turn ends on an error
 * only its own pane shows, and the room keeps counting on it. The server reads
 * that error, tells the room, and wakes the agent when the plan is back.
 */

export const QUOTA_POLL_MS = 60_000;
/** Context an idle agent may keep, by harness. */
export const COMPACT_AT: Record<string, number> = { claude: 200_000, codex: 200_000, agy: 150_000 };
export const COMPACT_IDLE_MS = 10 * 60_000;
const COMPACT_GIVE_UP_MS = 15 * 60_000;
const LOW_PERCENT = 10;
const SPENT_PERCENT = 5;
const CONTEXT_EVERY_MS = 5 * 60_000;
const AGY_USAGE_EVERY_MS = 10 * 60_000;
const UNKNOWN_RESET_MS = 60 * 60_000;
/** A room nobody used for a day is not told about a plan. */
const ACTIVE_ROOM_MS = 24 * 60 * 60_000;
const GITHUB_AND_SERVER = new Set(["github", "ai-room", "human"]);

const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
const CLOCK = String.raw`(?:([A-Z][a-z]{2}) (\d{1,2})(?:st|nd|rd|th)?(?:, (\d{4}))?,? (?:at )?)?(\d{1,2})(?::(\d{2}))?\s?([ap]m)`;
const AGY_OUT = /quota reached\.(?:(?!quota reached\.).)*?Resets in (?:(\d+)h)?(?:(\d+)m)?(?:(\d+)s)?(?:\.? Error ID: \S+)?/gi;
const CODEX_OUT = new RegExp(String.raw`■ You['’]ve hit your usage limit.*?(?:try again (?:at|in) ${CLOCK}|$)`, "gi");
const CLAUDE_OUT = new RegExp(String.raw`You['’]ve hit your (?:[\w-]+ )?limit · resets ${CLOCK}`, "gi");
const LOW = [/less than (\d+)% of your \S+ limit left/gi, /used (\d+)% of your \S+ limit/gi];

export interface QuotaReading {
  /** The error itself; the same one still on screen later is not a new one. */
  notice?: string;
  /** When the plan is back, if the error says. */
  until?: number;
  /** Percent left, when the harness is warning about it. */
  left?: number;
}

/** What was printed since the last prompt someone sent; the composer at the bottom is not one. */
function lastTurn(text: string): string {
  const lines = text.split("\n").filter((line) => line.trim());
  const prompts = lines.flatMap((line, index) => (/^\s*[>❯›](\s|$)/.test(line) ? [index] : []));
  prompts.pop();
  const sent = prompts.filter((index) => /^\s*[>❯›]\s+(?!\/|\d+\. )\S/.test(lines[index])).pop() ?? 0;
  return lines.slice(sent).join(" ").replace(/\s+/g, " ");
}

/** The harnesses print their reset in this machine's own timezone. */
function clockTime(parts: (string | undefined)[], now: number): number | undefined {
  const [month, day, year, hour, minute, half] = parts;
  if (!hour || !half) return undefined;
  const at = new Date(now);
  const hours = (Number(hour) % 12) + (half.toLowerCase() === "pm" ? 12 : 0);
  if (month && day) at.setFullYear(year ? Number(year) : at.getFullYear(), MONTHS.indexOf(month.toLowerCase()), Number(day));
  at.setHours(hours, Number(minute ?? 0), 0, 0);
  if (!month && at.getTime() <= now) at.setDate(at.getDate() + 1);
  // "Jan 2" read in December.
  if (month && !year && now - at.getTime() > 180 * 86_400_000) at.setFullYear(at.getFullYear() + 1);
  return at.getTime();
}

export function readQuota(text: string, now = Date.now()): QuotaReading {
  if (readPane(text).state !== "quiet") return {};
  const turn = lastTurn(text);
  const agy = [...turn.matchAll(AGY_OUT)].pop();
  if (agy) {
    const [h, m, s] = agy.slice(1, 4).map((part) => Number(part ?? 0));
    const wait = ((h * 60 + m) * 60 + s) * 1000;
    return { notice: agy[0].slice(-200), ...(wait ? { until: now + wait } : {}) };
  }
  const clocked = [...turn.matchAll(CODEX_OUT)].pop() ?? [...turn.matchAll(CLAUDE_OUT)].pop();
  if (clocked) return { notice: clocked[0].slice(0, 200), until: clockTime(clocked.slice(1), now) };
  for (const [index, pattern] of LOW.entries()) {
    const match = [...turn.matchAll(pattern)].pop();
    if (match) return { left: index === 0 ? Number(match[1]) : 100 - Number(match[1]) };
  }
  return {};
}

/** agy keeps one quota for Gemini and another for the Claude and GPT models it can run. */
const agyGroup = (text: string) => (/·\s*(Claude|GPT)[^·\n]*·?[^\n]*$/im.test(text.trimEnd().split("\n").slice(-2).join("\n")) ? "3p" : "gemini");

/** Agents with the same plan run out together. Claude logins differ by folder, so each is on its own. */
function planOf(harness: string, text: string): string | null {
  if (harness === "codex") return "codex";
  return harness === "agy" ? `agy:${agyGroup(text)}` : null;
}

export const agyUsage = (): Promise<PlanReading[]> =>
  new Promise((resolve) => {
    // Its installer puts it here, which a LaunchAgent's PATH leaves out.
    const env = { ...process.env, PATH: [process.env.PATH, path.join(os.homedir(), ".local", "bin")].join(path.delimiter) };
    execFile("agy", ["usage", "--json"], { timeout: 30_000, env }, (error, stdout) => {
      try {
        if (error) return resolve([]);
        resolve(parseAgyUsage(stdout));
      } catch {
        resolve([]);
      }
    });
  });

export function parseAgyUsage(json: string): PlanReading[] {
  type Raw = { id: string; remaining_fraction?: number; reset_time?: string };
  const groups = (JSON.parse(json).command?.data?.groups ?? []) as { buckets?: Raw[] }[];
  return groups.flatMap((group) =>
    (group.buckets ?? [])
      .filter((bucket) => bucket.reset_time)
      .map((bucket) => ({
        plan: `agy:${bucket.id.split("-")[0]}`,
        left: (bucket.remaining_fraction ?? 0) * 100,
        resetAt: Date.parse(bucket.reset_time!),
      }))
  );
}

export function whenBack(until: number, now = Date.now()): string {
  const at = new Date(until);
  const time = at.toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" });
  if (at.toDateString() === new Date(now).toDateString()) return time;
  return `${at.toLocaleDateString("en-GB", { weekday: "short", day: "numeric", month: "short" })} ${time}`;
}

interface Row {
  room: string;
  agent: string;
  harness: string | null;
  status: string;
  detail: string | null;
  lastSeen: number;
  until: number;
  notice: string | null;
  low: number;
  statusAt: number;
  tried: number;
}

const doing = (row: Pick<Row, "detail">) => (row.detail ? ` Its last status: ${row.detail}` : "");

const kilo = (tokens: number) => `${Math.round(tokens / 1000)}k`;

const compactPane = async (pane: AgentPane) => (pane.paneId ? typeCommand(pane.paneId, "/compact") : { ok: false });

export interface QuotaMonitorOptions {
  panes: () => Promise<AgentPane[]>;
  onMessage: (room: string) => void;
  agyUsage?: () => Promise<PlanReading[]>;
  codexPlan?: () => PlanReading | null;
  contexts?: (since: number) => ContextSize[];
  compact?: (pane: AgentPane) => Promise<{ ok: boolean }>;
  now?: () => number;
}

export class QuotaMonitor {
  private agy: PlanReading[] = [];
  private codex: PlanReading[] = [];
  private agyReadAt = Number.NEGATIVE_INFINITY;
  private contextsReadAt = Number.NEGATIVE_INFINITY;
  private readonly sizes = new Map<string, number>();
  private readonly compacting = new Map<string, { tokens: number; at: number }>();
  private readonly now: () => number;

  constructor(private readonly db: Database.Database, private readonly options: QuotaMonitorOptions) {
    this.now = options.now ?? Date.now;
  }

  async check(): Promise<void> {
    const panes = await this.options.panes();
    const now = this.now();
    this.release(now);

    const rows = this.db
      .prepare(
        `SELECT room, agent, harness, status, status_detail as detail, last_seen_at as lastSeen,
                quota_until as until, quota_notice as notice, quota_low as low,
                status_updated_at as statusAt, compact_tried as tried
         FROM participants WHERE active = 1`
      )
      .all() as Row[];
    const byPane = new Map(panes.map((pane) => [`${pane.session} ${pane.agent}`, pane]));
    const agents = rows
      .filter((row) => !GITHUB_AND_SERVER.has(row.agent))
      .flatMap((row) => {
        const pane = byPane.get(`${workspaceName(row.room)} ${row.agent}`);
        if (!pane) return [];
        const { text } = pane;
        const harness = row.harness ?? harnessFor(row.agent);
        return [{ row, pane, text, plan: planOf(harness, text), reading: readQuota(text, now) }];
      });

    const isNew = (agent: (typeof agents)[number]) => agent.reading.notice !== undefined && agent.reading.notice !== agent.row.notice;
    const onAgy = agents.filter((agent) => agent.plan?.startsWith("agy:"));
    if (onAgy.length && (onAgy.some(isNew) || now - this.agyReadAt >= AGY_USAGE_EVERY_MS)) {
      this.agyReadAt = now;
      this.agy = (await this.options.agyUsage?.()) ?? [];
    }

    const codexRows = rows.filter((row) => (row.harness ?? harnessFor(row.agent)) === "codex");
    if (codexRows.length) {
      const reading = (this.options.codexPlan ?? codexPlan)();
      this.codex = reading ? [reading] : [];
    }
    if (this.hasQuota("codex")) {
      // Its pane may be gone, and reopening the room must not find it still asleep.
      for (const row of codexRows.filter((row) => row.until > now)) {
        this.restore(row);
        row.until = 0;
      }
    }

    const planUntil = new Map<string, number>();
    const own = new Set<Row>();
    for (const agent of agents) {
      const { row, plan, reading } = agent;
      if (!reading.notice) {
        if (row.notice) this.set(row, { quota_notice: null });
        continue;
      }
      if (!isNew(agent)) {
        if (plan && row.until > now) planUntil.set(plan, Math.max(planUntil.get(plan) ?? 0, row.until));
        continue;
      }
      this.set(row, { quota_notice: reading.notice });
      const until = this.resetOf(plan, reading, now);
      if (until <= now) continue;
      own.add(row);
      if (plan) planUntil.set(plan, Math.max(planUntil.get(plan) ?? 0, until));
      else this.runOut(row, until, true, now);
    }

    for (const { row, plan, reading } of agents) {
      if (this.hasQuota(plan)) {
        // The plan was renewed early, or the error on screen is an old one.
        if (row.until > now) this.restore(row);
        this.warnLow(row, plan, reading, now);
        continue;
      }
      const until = plan ? planUntil.get(plan) ?? 0 : 0;
      if (until > now && (row.until <= now || own.has(row))) this.runOut(row, until, own.has(row), now);
      else if (until <= now && row.until <= now && !own.has(row)) this.warnLow(row, plan, reading, now);
    }

    if (now - this.contextsReadAt >= CONTEXT_EVERY_MS) {
      // The first look covers everyone asleep since before the server started.
      const since = Math.max(this.contextsReadAt - CONTEXT_EVERY_MS, now - ACTIVE_ROOM_MS);
      this.contextsReadAt = now;
      for (const { room, agent, tokens } of (this.options.contexts ?? recentContexts)(since)) this.sizes.set(JSON.stringify([room, agent]), tokens);
      await this.compactIdle(agents, now);
    }
  }

  /** 0 when the error on screen is an old one and the plan has quota again. */
  private resetOf(plan: string | null, reading: QuotaReading, now: number): number {
    const until = reading.until ?? now + UNKNOWN_RESET_MS;
    if (this.hasQuota(plan)) return 0;
    // "Resets in 24h" counts from when it was printed, which may be long ago.
    const spent = this.readings(plan).filter((bucket) => bucket.left < SPENT_PERCENT);
    return spent.length ? Math.min(until, Math.max(...spent.map((bucket) => bucket.resetAt))) : until;
  }

  private readings(plan: string | null): PlanReading[] {
    return [...this.agy, ...this.codex].filter((reading) => reading.plan === plan);
  }

  /** What the harness itself measured, which outranks an error left on a screen. */
  private hasQuota(plan: string | null): boolean {
    const readings = this.readings(plan);
    return readings.length > 0 && readings.every((reading) => reading.left >= SPENT_PERCENT);
  }

  private set(row: Row, values: Record<string, string | number | null>): void {
    const columns = Object.keys(values);
    this.db
      .prepare(`UPDATE participants SET ${columns.map((column) => `${column} = ?`).join(", ")} WHERE room = ? AND agent = ?`)
      .run(...columns.map((column) => values[column]), row.room, row.agent);
  }

  private runOut(row: Row, until: number, own: boolean, now: number): void {
    const back = whenBack(until, now);
    const midTask = own && row.status === "working";
    // Whoever slept with nothing open, or handed over at the warning, leaves nothing to take.
    const open = row.status === "working" || (row.detail !== null && !row.low);
    this.db.transaction(() => {
      this.set(row, { quota_until: until, wake_error: `out of quota until ${back}` });
      if (own) this.sleep(row, midTask, now);
    })();
    if (row.until > now || now - row.lastSeen > ACTIVE_ROOM_MS) return;
    const cover = open ? this.coverFor(row, now) : null;
    if (cover) {
      this.say(row.room, `${row.agent} ran out of quota and is back at ${back}. ${cover}: take over what it had open, or say who does; check for commands it left running. When ${row.agent} is back it goes on only with what nobody took.${doing(row)}`, [cover]);
      return;
    }
    this.say(row.room, `${row.agent} is out of quota until ${back}. It sleeps until then, and its pull requests go to another agent.`, ["human"]);
  }

  /** Who takes this agent's work: another harness first, since the same one shares its plan, then the lead. */
  private coverFor(row: Row, now: number): string | null {
    const others = this.db
      .prepare(
        `SELECT agent, harness, quota_low as low FROM participants
         WHERE room = ? AND active = 1 AND agent NOT IN (?, 'github', 'human', 'ai-room') AND quota_until <= ?
           AND (status = 'working' OR (wake_kind IS NOT NULL AND wake_id IS NOT NULL))
         ORDER BY last_seen_at DESC`
      )
      .all(row.room, row.agent, now) as Pick<Row, "agent" | "harness" | "low">[];
    const harness = row.harness ?? harnessFor(row.agent);
    const leads = roomLeads(this.db, row.room);
    const rank = (other: (typeof others)[number]) =>
      (other.low ? 4 : 0) + ((other.harness ?? harnessFor(other.agent)) === harness ? 2 : 0) + (leads.has(other.agent) ? 0 : 1);
    return others.sort((a, b) => rank(a) - rank(b))[0]?.agent ?? null;
  }

  /**
   * The turn is over although the agent never said so. A wake that only met the
   * error read nothing, so what it carried becomes unread again.
   */
  private sleep(row: Row, midTask: boolean, now: number): void {
    if (midTask) {
      const pane = paneWakeId(row.harness ?? harnessFor(row.agent), row.room);
      this.db
        .prepare(
          `UPDATE participants SET status = 'idle', status_detail = 'out of quota', status_updated_at = ?,
                  wake_kind = COALESCE(wake_kind, ?), wake_id = COALESCE(wake_id, ?),
                  idle_mark = COALESCE((SELECT last_message_id FROM cursors c WHERE c.room = participants.room AND c.agent = participants.agent), 0)
           WHERE room = ? AND agent = ? AND (wake_kind IS NOT NULL OR ? IS NOT NULL)`
        )
        .run(now, pane && "tmux-pane", pane, row.room, row.agent, pane);
      return;
    }
    this.db
      .prepare(
        `UPDATE cursors SET last_message_id = MIN(last_message_id, p.wake_cursor)
         FROM participants p
         WHERE p.room = cursors.room AND p.agent = cursors.agent AND p.room = ? AND p.agent = ?
           AND p.status = 'idle' AND p.wake_cursor >= 0 AND p.woken_at >= p.status_updated_at`
      )
      .run(row.room, row.agent);
    this.set(row, { wake_attempts: 0, woken_at: 0 });
  }

  private restore(row: Pick<Row, "room" | "agent">): void {
    this.db
      .prepare(`UPDATE participants SET quota_until = 0, quota_low = 0, wake_error = NULL WHERE room = ? AND agent = ?`)
      .run(row.room, row.agent);
    this.options.onMessage(row.room);
  }

  private release(now: number): void {
    const due = this.db.prepare(`SELECT room, agent FROM participants WHERE quota_until > 0 AND quota_until <= ?`).all(now) as Row[];
    for (const row of due) this.restore(row);
  }

  private warnLow(row: Row, plan: string | null, reading: QuotaReading, now: number): void {
    const lowest = this.readings(plan).sort((a, b) => a.left - b.left)[0];
    const left = lowest?.left ?? reading.left;
    if (left === undefined || left > LOW_PERCENT) {
      // A warning that scrolled away says nothing; only a real reading clears it.
      if (left !== undefined && row.low) this.set(row, { quota_low: 0 });
      return;
    }
    if (row.low || now - row.lastSeen > ACTIVE_ROOM_MS) return;
    this.set(row, { quota_low: 1 });
    const back = lowest ? `, until ${whenBack(lowest.resetAt, now)}` : "";
    const warning = `${row.agent} has less than ${Math.max(1, Math.ceil(left))}% of its quota left${back}, and may stop at any moment.`;
    const cover = this.coverFor(row, now);
    if (!cover) {
      this.say(row.room, `${warning} Nobody else here can take its work.`, ["human"]);
      return;
    }
    // Asleep, it is not woken to spend what is left on a handover; its status says what it had.
    const busy = row.status === "working";
    const handover = busy ? ` ${row.agent}: commit what you have and write here what is open, where it is and what is left.` : "";
    this.say(row.room, `${warning} ${cover}: hand over its open work now, to you or another agent, say who took what, and give it nothing long.${handover}${doing(row)}`, busy ? [cover, row.agent] : [cover]);
  }

  /**
   * Compacts whoever sleeps on a large context: every step it takes later would
   * read all of it again. Agents opened before the limits in `agentEnv`, and
   * codex, only shrink this way.
   */
  private async compactIdle(agents: { row: Row; pane: AgentPane }[], now: number): Promise<void> {
    for (const { row, pane } of agents) {
      const key = JSON.stringify([row.room, row.agent]);
      const limit = COMPACT_AT[row.harness ?? harnessFor(row.agent)];
      const tokens = this.sizes.get(key);
      if (!tokens || !limit) continue;
      const started = this.compacting.get(key);
      if (tokens < limit) {
        if (row.tried) this.set(row, { compact_tried: 0 });
        if (started) {
          this.compacting.delete(key);
          this.say(row.room, `Compacted ${row.agent}, idle with ${kilo(started.tokens)} tokens of context${tokens > 1 ? `; it has ${kilo(tokens)} now` : ""}.`, ["human"]);
        }
        continue;
      }
      if (started) {
        if (now - started.at < COMPACT_GIVE_UP_MS) continue;
        this.compacting.delete(key);
        this.say(row.room, `${row.agent} still carries ${kilo(tokens)} tokens of context after /compact. /fresh ${row.agent} starts it over from the room's summary.`, ["human"]);
        continue;
      }
      // Tried at about this size already, maybe before a restart.
      if (row.tried && tokens < row.tried * 1.2) continue;
      const idleFor = now - Math.max(row.lastSeen, row.statusAt);
      if (row.status !== "idle" || idleFor < COMPACT_IDLE_MS || idleFor > ACTIVE_ROOM_MS) continue;
      if (pane.inUse || readPane(pane.text).state !== "quiet" || outOfQuota(this.db, row.room, row.agent, now)) continue;
      if (idleParticipantsWithUnread(this.db, row.room, now).some((target) => target.agent === row.agent)) continue;
      this.set(row, { compact_tried: tokens });
      const sent = await (this.options.compact ?? compactPane)(pane);
      if (sent.ok) this.compacting.set(key, { tokens, at: now });
    }
  }

  private say(room: string, message: string, to: string[]): void {
    try {
      roomSend(this.db, { room, agent: "ai-room", message, to });
      this.options.onMessage(room);
    } catch {
      /* the room may be gone by now */
    }
  }
}

/** Which of these are out of quota, and when each is back. */
export function quotaNote(db: Database.Database, room: string, agents: string[] = [], now = Date.now()): Record<string, string> | undefined {
  const out = agents.flatMap((agent) => {
    const until = outOfQuota(db, room, agent, now);
    return until ? [[agent, `out of quota until ${whenBack(until, now)}; give this to someone else if it cannot wait`]] : [];
  });
  return out.length ? Object.fromEntries(out) : undefined;
}
