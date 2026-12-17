import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { claudeDir as claudeHome, codexDir as codexHome } from "./platform.js";

/**
 * Tokens each room's agents spent, read from the harnesses' own session logs:
 * Claude Code's transcripts, Codex's rollouts and agy's transcripts. A session
 * belongs to a room when its first prompt is the one ai-room launches it with;
 * an agy subagent belongs to the agent that started it.
 */
export interface AgentUsage {
  room: string;
  agent: string;
  harness: "claude" | "codex" | "agy";
  sessions: number;
  input: number;
  cached: number;
  output: number;
  /** Codex only: how much of the plan's rate-limit window the latest session had used. */
  planUsedPercent?: number;
  planWindowMinutes?: number;
  lastAt: number;
}

const JOIN = /Join the ai-room \\?"([^"\\]+)\\?" as agent \\?"([^"\\]+)\\?"/;

function recentFiles(dir: string, since: number, depth: number): string[] {
  const found: string[] = [];
  const walk = (current: string, level: number) => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(current, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory() && level < depth) walk(full, level + 1);
      else if (entry.isFile() && entry.name.endsWith(".jsonl")) {
        try {
          if (fs.statSync(full).mtimeMs >= since) found.push(full);
        } catch {
          /* gone meanwhile */
        }
      }
    }
  };
  walk(dir, 0);
  return found;
}

/** The room and agent a session was launched for, from its first lines only. */
function roomOf(lines: string[]): { room: string; agent: string } | null {
  for (const line of lines.slice(0, 60)) {
    const match = JOIN.exec(line);
    if (match) return { room: match[1], agent: match[2] };
  }
  return null;
}

/** A conversation started over in the same pane has no launch prompt; its first call to the room says whose it is. */
function speakerOf(lines: string[]): { room: string; agent: string } | null {
  for (const line of lines) {
    const input = /"name":"mcp__ai-room__room_(?:join|idle|send|set_status)","input":(\{[^}]*)/.exec(line)?.[1] ?? "";
    const room = /"room":"([^"]+)"/.exec(input)?.[1];
    const agent = /"agent":"([^"]+)"/.exec(input)?.[1];
    if (room && agent) return { room, agent };
  }
  return null;
}

function add(totals: Map<string, AgentUsage>, entry: AgentUsage): void {
  const key = JSON.stringify([entry.room, entry.agent, entry.harness]);
  const current = totals.get(key);
  if (!current) {
    totals.set(key, entry);
    return;
  }
  current.sessions += entry.sessions;
  current.input += entry.input;
  current.cached += entry.cached;
  current.output += entry.output;
  if (entry.lastAt >= current.lastAt) {
    current.lastAt = entry.lastAt;
    current.planUsedPercent = entry.planUsedPercent ?? current.planUsedPercent;
    current.planWindowMinutes = entry.planWindowMinutes ?? current.planWindowMinutes;
  }
}

function claudeSession(file: string): AgentUsage | null {
  const lines = fs.readFileSync(file, "utf8").split("\n");
  const owner = roomOf(lines);
  if (!owner) return null;
  // A streamed reply is logged once per chunk with the same usage; count each message once.
  const seen = new Set<string>();
  const usage = { input: 0, cached: 0, output: 0, lastAt: 0 };
  for (const line of lines) {
    if (!line.includes('"usage"')) continue;
    try {
      const entry = JSON.parse(line) as { timestamp?: string; message?: { id?: string; usage?: Record<string, number> } };
      const u = entry.message?.usage;
      const id = entry.message?.id;
      if (!u || (id && seen.has(id))) continue;
      if (id) seen.add(id);
      usage.input += (u.input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0);
      usage.cached += u.cache_read_input_tokens ?? 0;
      usage.output += u.output_tokens ?? 0;
      usage.lastAt = Math.max(usage.lastAt, Date.parse(entry.timestamp ?? "") || 0);
    } catch {
      /* a partial line */
    }
  }
  return { ...owner, harness: "claude", sessions: 1, ...usage };
}

type CodexEvent = {
  timestamp?: string;
  payload?: {
    type?: string;
    info?: { total_token_usage?: Record<string, number> } | null;
    rate_limits?: { primary?: { used_percent?: number; window_minutes?: number } | null } | null;
  };
};

function codexSession(file: string): AgentUsage | null {
  const lines = fs.readFileSync(file, "utf8").split("\n");
  const owner = roomOf(lines);
  if (!owner) return null;
  const usage: AgentUsage = { ...owner, harness: "codex", sessions: 1, input: 0, cached: 0, output: 0, lastAt: 0 };
  let counted = false;
  // The totals and the plan window do not always come in the same event; take the latest of each.
  for (let i = lines.length - 1; i >= 0 && (!counted || usage.planUsedPercent === undefined); i -= 1) {
    if (!lines[i].includes('"token_count"')) continue;
    let entry: CodexEvent;
    try {
      entry = JSON.parse(lines[i]) as CodexEvent;
    } catch {
      continue;
    }
    const total = entry.payload?.info?.total_token_usage;
    if (total && !counted) {
      counted = true;
      usage.cached = total.cached_input_tokens ?? 0;
      usage.input = (total.input_tokens ?? 0) - usage.cached;
      usage.output = total.output_tokens ?? 0;
      usage.lastAt = Date.parse(entry.timestamp ?? "") || 0;
    }
    const plan = entry.payload?.rate_limits?.primary;
    if (plan?.used_percent !== undefined && usage.planUsedPercent === undefined) {
      usage.planUsedPercent = plan.used_percent;
      usage.planWindowMinutes = plan.window_minutes;
    }
  }
  return usage;
}

/** Where agy keeps `<conversation>/.system_generated/logs/transcript.jsonl`. */
function agySessions(dir: string, since: number): AgentUsage[] {
  type Owner = { room: string; agent: string };
  const owners = new Map<string, Owner | { parent: string }>();
  const transcript = (id: string) => path.join(dir, id, ".system_generated", "logs", "transcript.jsonl");
  const read = (id: string): string[] => {
    try {
      return fs.readFileSync(transcript(id), "utf8").split("\n");
    } catch {
      return [];
    }
  };
  const ownerOf = (id: string, lines = read(id), depth = 0): Owner | null => {
    if (!owners.has(id)) {
      const parent = /\bsender=([0-9a-f-]{36})\b/.exec(lines[0] ?? "")?.[1];
      const owner = roomOf(lines) ?? (parent ? { parent } : null);
      if (owner) owners.set(id, owner);
    }
    const owner = owners.get(id);
    if (!owner || depth > 5) return null;
    return "parent" in owner ? ownerOf(owner.parent, undefined, depth + 1) : owner;
  };
  const found: AgentUsage[] = [];
  let ids: string[] = [];
  try {
    ids = fs.readdirSync(dir);
  } catch {
    return found;
  }
  for (const id of ids) {
    try {
      if (fs.statSync(transcript(id)).mtimeMs < since) continue;
    } catch {
      continue;
    }
    const lines = read(id);
    const owner = ownerOf(id, lines);
    if (!owner) continue;
    const usage: AgentUsage = { ...owner, harness: "agy", sessions: 1, input: 0, cached: 0, output: 0, lastAt: 0 };
    for (const line of lines) {
      if (!line.includes('"input_tokens"')) continue;
      try {
        const step = JSON.parse(line) as { created_at?: string; input_tokens?: number; cache_read_tokens?: number; output_tokens?: number };
        usage.input += step.input_tokens ?? 0;
        usage.cached += step.cache_read_tokens ?? 0;
        usage.output += step.output_tokens ?? 0;
        usage.lastAt = Math.max(usage.lastAt, Date.parse(step.created_at ?? "") || 0);
      } catch {
        /* a partial line */
      }
    }
    found.push(usage);
  }
  return found;
}

function logDirs(options: { claudeDir?: string; codexDir?: string; agyDir?: string }) {
  return {
    claudeDir: options.claudeDir ?? process.env.AI_ROOM_CLAUDE_PROJECTS ?? path.join(claudeHome(), "projects"),
    codexDir: options.codexDir ?? process.env.AI_ROOM_CODEX_SESSIONS ?? path.join(codexHome(), "sessions"),
    agyDir: options.agyDir ?? process.env.AI_ROOM_AGY_BRAIN ?? path.join(os.homedir(), ".gemini", "antigravity-cli", "brain"),
  };
}

export function roomUsage(options: { room?: string; days?: number; claudeDir?: string; codexDir?: string; agyDir?: string } = {}): AgentUsage[] {
  const since = Date.now() - (options.days ?? 7) * 86_400_000;
  const { claudeDir, codexDir, agyDir } = logDirs(options);
  const totals = new Map<string, AgentUsage>();
  for (const usage of agySessions(agyDir, since)) {
    if (!options.room || usage.room === options.room) add(totals, usage);
  }
  for (const file of recentFiles(claudeDir, since, 2)) {
    const usage = claudeSession(file);
    if (usage && (!options.room || usage.room === options.room)) add(totals, usage);
  }
  for (const file of recentFiles(codexDir, since, 4)) {
    const usage = codexSession(file);
    if (usage && (!options.room || usage.room === options.room)) add(totals, usage);
  }
  return [...totals.values()].sort((a, b) => a.room.localeCompare(b.room) || b.input + b.output - (a.input + a.output));
}

export interface ContextSize {
  room: string;
  agent: string;
  tokens: number;
}

const HEAD_BYTES = 256 * 1024;
/** A compaction alone can write 400 KB after the last step. */
const TAIL_BYTES = 1024 * 1024;

/** Both ends of a log; the launch prompt is in the first, the latest step in the second. */
function ends(file: string): { head: string[]; tail: string[] } {
  const fd = fs.openSync(file, "r");
  try {
    const size = fs.fstatSync(fd).size;
    const read = (bytes: number, from: number) => {
      const buffer = Buffer.alloc(Math.min(bytes, size));
      return buffer.toString("utf8", 0, fs.readSync(fd, buffer, 0, buffer.length, Math.max(0, from))).split("\n");
    };
    return { head: read(HEAD_BYTES, 0), tail: read(TAIL_BYTES, size - TAIL_BYTES) };
  } finally {
    fs.closeSync(fd);
  }
}

export interface PlanReading {
  plan: string;
  /** Percent of the plan's window still left. */
  left: number;
  resetAt: number;
}

/**
 * What codex last measured of its plan. Once spent it logs no percentage, so
 * the newest entry without one means only its own error can say when it is back.
 */
export function codexPlan(dir?: string): PlanReading | null {
  let newest: { at: string; plan?: { used_percent?: number; resets_at?: number } | null } | null = null;
  const files = recentFiles(logDirs({ codexDir: dir }).codexDir, Date.now() - 86_400_000, 4)
    .map((file) => ({ file, at: fs.statSync(file, { throwIfNoEntry: false })?.mtimeMs ?? 0 }))
    .sort((a, b) => b.at - a.at)
    .slice(0, 5);
  for (const { file } of files) {
    try {
      const line = ends(file).tail.reverse().find((entry) => entry.includes('"rate_limits":{'));
      if (!line) continue;
      const entry = JSON.parse(line) as { timestamp: string; payload?: { rate_limits?: { primary?: { used_percent?: number; resets_at?: number } | null } } };
      if (!newest || entry.timestamp > newest.at) newest = { at: entry.timestamp, plan: entry.payload?.rate_limits?.primary };
    } catch {
      /* a partial line, or gone meanwhile */
    }
  }
  const { used_percent: used, resets_at: resetsAt } = newest?.plan ?? {};
  return used === undefined || !resetsAt ? null : { plan: "codex", left: 100 - used, resetAt: resetsAt * 1000 };
}

/** Claude's own marker says how much is left; agy's does not, so any size will do. */
const COMPACTED = 1;

function contextOf(line: string): number {
  if (!/_tokens|"compact_boundary"|"CHECKPOINT"/.test(line)) return 0;
  try {
    const entry = JSON.parse(line);
    if (entry.isSidechain) return 0;
    if (entry.subtype === "compact_boundary") return entry.compactMetadata?.postTokens || COMPACTED;
    if (entry.type === "CHECKPOINT") return COMPACTED;
    const claude = entry.message?.usage;
    if (claude) return (claude.input_tokens ?? 0) + (claude.cache_read_input_tokens ?? 0) + (claude.cache_creation_input_tokens ?? 0);
    const codex = entry.payload?.info?.last_token_usage;
    // Right after compacting, codex counts no input yet.
    if (codex) return codex.input_tokens || codex.total_tokens || 0;
    return (entry.input_tokens ?? 0) + (entry.cache_read_tokens ?? 0);
  } catch {
    return 0;
  }
}

/** How much context each agent carried on its latest step, for sessions that moved since then. */
export function recentContexts(since: number, dirs: { claudeDir?: string; codexDir?: string; agyDir?: string } = {}): ContextSize[] {
  const { claudeDir, codexDir, agyDir } = logDirs(dirs);
  const latest = new Map<string, ContextSize & { at: number }>();
  for (const file of [...recentFiles(claudeDir, since, 2), ...recentFiles(codexDir, since, 4), ...recentFiles(agyDir, since, 4)]) {
    try {
      const { head, tail } = ends(file);
      const owner = roomOf(head) ?? speakerOf([...head, ...tail]);
      const tokens = owner && tail.reverse().map(contextOf).find(Boolean);
      if (!owner || !tokens) continue;
      const key = JSON.stringify([owner.room, owner.agent]);
      const at = fs.statSync(file).mtimeMs;
      if (at > (latest.get(key)?.at ?? 0)) latest.set(key, { ...owner, tokens, at });
    } catch {
      /* gone meanwhile */
    }
  }
  return [...latest.values()].map(({ at: _, ...size }) => size);
}

const compact = (n: number) =>
  n >= 1_000_000 ? `${(n / 1_000_000).toFixed(1)}M` : n >= 1_000 ? `${Math.round(n / 1_000)}k` : String(n);

/** One line per agent: fresh input, cache reads (cheap), output, and Codex's plan window. */
export function renderUsage(rows: AgentUsage[]): string {
  if (!rows.length) return "no sessions launched by ai-room in that period.";
  const lines: string[] = [];
  let room = "";
  for (const row of rows) {
    if (row.room !== room) {
      room = row.room;
      lines.push(`${lines.length ? "\n" : ""}${room}`);
    }
    const plan = row.planUsedPercent === undefined ? "" : `  plan ${row.planUsedPercent}% of ${Math.round((row.planWindowMinutes ?? 0) / 60)}h`;
    lines.push(
      `  ${row.agent.padEnd(10)} input ${compact(row.input).padStart(6)}  cache ${compact(row.cached).padStart(6)}  output ${compact(row.output).padStart(6)}  ${row.sessions} session(s)${plan}`
    );
  }
  return lines.join("\n");
}
