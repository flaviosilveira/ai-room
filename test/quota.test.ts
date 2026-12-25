import { beforeEach, describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type Database from "better-sqlite3";
import { openDb } from "../src/db/index.js";
import { QuotaMonitor, parseAgyUsage, quotaNote, readQuota } from "../src/quota.js";
import { hasDraft, workspaceName } from "../src/session.js";
import { roomHistory, roomIdle, roomJoin, roomSend, roomSetStatus, roomWho } from "../src/store.js";
import { codexPlan, recentContexts, type ContextSize, type PlanReading } from "../src/usage.js";
import { WakeService } from "../src/wake.js";

const NOW = new Date(2026, 11, 17, 14, 30).getTime();
const HOUR = 3_600_000;
const RULE = "─".repeat(40);
const agyPane = (body: string, model = "Gemini 4 Neon · medium") => `${body}\n${RULE}\n>\n${RULE}\n? for shortcuts      auto · ${model}`;
const agyOut = (id = "x-1", wait = "24h19m41s") =>
  agyPane(`> ai-room notification (automated): 1 unread\n⚠ Individual quota reached. Please upgrade your subscription to increase your\nlimits. Resets in ${wait}.\nError ID: ${id}`);
const codexPane = (body: string) => `${body}\n› Ask Codex to do anything\n  GPT-6-Astra medium · ~/dev`;
const CODEX_OUT = codexPane(
  "› ai-room notification (automated): 6 unread\n■ You’ve hit your usage limit. Visit https://chatgpt.com/codex/settings/usage to\npurchase more credits or try again at Dec 21st, 2026 10:00 PM."
);
const CODEX_BACK = new Date(2026, 11, 21, 22, 0).getTime();
const CODEX_WAKE = { kind: "codex-queue" as const, id: "00000000-1111-2222-3333-444444444444" };

describe("reading a plan's limit from the pane", () => {
  it("finds the reset in each harness's own words", () => {
    expect(readQuota(agyOut(), NOW).until).toBe(NOW + (24 * 60 + 19) * 60_000 + 41_000);
    expect(readQuota(CODEX_OUT, NOW).until).toBe(CODEX_BACK);
    const claude = (reset: string) => `❯ go\n  ⎿  You've hit your weekly limit · resets ${reset} (America/Sao_Paulo)\n${RULE}\n❯ \n${RULE}`;
    expect(readQuota(claude("Dec 20 at 11am"), NOW).until).toBe(new Date(2026, 11, 20, 11).getTime());
    expect(readQuota(claude("11am"), NOW).until).toBe(new Date(2026, 11, 18, 11).getTime());
    expect(readQuota(claude("3:30pm"), NOW).until).toBe(new Date(2026, 11, 17, 15, 30).getTime());
    expect(readQuota(claude("Jan 2 at 9am"), NOW).until).toBe(new Date(2027, 0, 2, 9).getTime());
  });

  it("takes the latest error, past a prompt the human typed and a slash command", () => {
    const pane = agyPane(
      "> ai-room notification\n⚠ Individual quota reached. Resets in 2h4m5s.\nError ID: a\n> wakeup\n⚠ Individual quota reached. Resets in 24h0m0s.\nError ID: b\n> /model\n  ⎿  Exited /model command"
    );
    expect(readQuota(pane, NOW).until).toBe(NOW + 24 * HOUR);
    expect(readQuota(pane, NOW).notice).toContain("Error ID: b");
  });

  it("ignores an error from before the last prompt, and one on a busy pane", () => {
    expect(readQuota(agyPane("⚠ Individual quota reached. Resets in 2h.\nError ID: a\n> go on\n● Called 2 MCP tools"), NOW)).toEqual({});
    expect(readQuota(CODEX_OUT.replace("› Ask", "• Working (12s • esc to interrupt)\n› Ask"), NOW)).toEqual({});
  });

  it("reads the warning before the end", () => {
    expect(readQuota(codexPane("⚠ Heads up, you have less than 10% of your weekly limit left.\n⚠ Heads up, you have less than 5% of your weekly limit left."), NOW)).toEqual({ left: 5 });
    expect(readQuota("You've used 92% of your weekly limit · resets Dec 20", NOW)).toEqual({ left: 8 });
  });

  it("reads agy's own usage report", () => {
    const report = { command: { data: { groups: [{ buckets: [{ id: "gemini-weekly", remaining_fraction: 0.008, reset_time: "2026-12-17T21:37:07Z" }] }, { buckets: [{ id: "3p-weekly", remaining_fraction: 1 }] }] } } };
    expect(parseAgyUsage(JSON.stringify(report))).toEqual([{ plan: "agy:gemini", left: 0.8, resetAt: Date.parse("2026-12-17T21:37:07Z") }]);
  });
});

describe("the quota monitor", () => {
  let db: Database.Database;
  let now: number;
  let screens: Record<string, string>;
  let buckets: PlanReading[];
  let codex: PlanReading | null;
  let contexts: ContextSize[];
  let touched: string[];
  let monitor: QuotaMonitor;
  const who = (agent: string, room = "r") => roomWho(db, { room }).find((p) => p.agent === agent)!;
  const said = (room = "r") => roomHistory(db, { room }).filter((m) => m.agent === "ai-room");
  const working = (agent: string, detail?: string) => roomSetStatus(db, { room: "r", agent, status: "working", detail });

  beforeEach(() => {
    db = openDb(":memory:");
    now = Date.now();
    screens = {};
    buckets = [];
    codex = null;
    contexts = [];
    touched = [];
    roomJoin(db, { room: "r", agent: "human" });
    roomJoin(db, { room: "r", agent: "claude", role: "lead" });
    roomJoin(db, { room: "r", agent: "agy" });
    roomIdle(db, { room: "r", agent: "claude", wake: { kind: "tmux-pane", id: workspaceName("r") } });
    monitor = new QuotaMonitor(db, {
      panes: async () =>
        Object.entries(screens).map(([key, text]) => {
          const [room, agent] = key.split("/");
          return { session: workspaceName(room), agent, text };
        }),
      agyUsage: async () => buckets,
      codexPlan: () => codex,
      contexts: () => contexts,
      onMessage: (room) => touched.push(room),
      now: () => now,
    });
  });

  it("hands unfinished work to the lead, once, and leaves the agent asleep", async () => {
    working("agy", "pnpm test on #4623");
    screens["r/agy"] = agyOut();
    await monitor.check();
    await monitor.check();
    expect(said()).toHaveLength(1);
    expect(said()[0].to).toEqual(["claude"]);
    expect(said()[0].content).toContain("Its last status: pnpm test on #4623");
    expect(who("agy").status).toBe("idle");
    expect(who("agy").wake).toEqual({ kind: "tmux-pane", id: workspaceName("r") });
    expect(quotaNote(db, "r", ["agy", "claude"])).toHaveProperty("agy");
    expect(quotaNote(db, "r", ["claude"])).toBeUndefined();
  });

  it("gives a wake that only met the error back, and wakes again at the reset", async () => {
    roomIdle(db, { room: "r", agent: "agy", wake: { kind: "tmux-pane", id: workspaceName("r") } });
    const delivered: string[] = [];
    const wake = new WakeService({ now: () => now, schedule: () => {}, deliver: (_s, _a, message) => (delivered.push(message), { ok: true }) });
    roomSend(db, { room: "r", agent: "human", origin: "human", message: "revisa isso", to: ["agy"] });
    wake.wakeRoom(db, "r");
    expect(who("agy").unread).toBe(0);

    screens["r/agy"] = agyOut("x-1", "2h0m0s");
    await monitor.check();
    expect(who("agy").unread).toBeGreaterThan(0);
    now += HOUR;
    await monitor.check();
    wake.wakeRoom(db, "r");
    expect(delivered).toHaveLength(1);

    now += HOUR + 60_000;
    touched = [];
    await monitor.check();
    expect(touched).toEqual(["r"]);
    wake.wakeRoom(db, "r");
    expect(delivered).toHaveLength(2);
    expect(who("agy").wakeError).toBeNull();
  });

  it("trusts agy's usage report over an old error's countdown", async () => {
    buckets = [{ plan: "agy:gemini", left: 0.8, resetAt: now + 4 * HOUR }];
    screens["r/agy"] = agyOut();
    await monitor.check();
    now += 4 * HOUR + 1;
    await monitor.check();
    expect(quotaNote(db, "r", ["agy"], now)).toBeUndefined();
  });

  it("ignores an old error once the report shows quota", async () => {
    buckets = [{ plan: "agy:gemini", left: 90, resetAt: now + 4 * HOUR }];
    screens["r/agy"] = agyOut();
    await monitor.check();
    expect(said()).toEqual([]);
  });

  it("puts every codex to sleep with the plan they share, but not agy on another model group", async () => {
    for (const room of ["r", "s"]) roomJoin(db, { room, agent: "codex" });
    roomIdle(db, { room: "s", agent: "codex", wake: CODEX_WAKE });
    roomJoin(db, { room: "s", agent: "agy" });
    screens = { "r/codex": CODEX_OUT, "s/codex": codexPane("• done"), "r/agy": agyOut(), "s/agy": agyPane("● ok", "Claude Sonnet 5.5 · medium") };
    now = NOW;
    await monitor.check();
    expect(quotaNote(db, "s", ["codex"], now)).toHaveProperty("codex");
    expect(quotaNote(db, "s", ["agy"], now)).toBeUndefined();
    expect(quotaNote(db, "r", ["agy"], now)).toHaveProperty("agy");
  });

  it("believes codex's own log over an error left on a screen", async () => {
    now = NOW;
    for (const room of ["r", "s"]) roomJoin(db, { room, agent: "codex" });
    screens = { "r/codex": CODEX_OUT, "s/codex": CODEX_OUT };
    await monitor.check();
    expect(quotaNote(db, "r", ["codex"], now)).toHaveProperty("codex");
    codex = { plan: "codex", left: 97, resetAt: now + 100 * HOUR };
    delete screens["s/codex"];
    await monitor.check();
    screens["r/codex"] = codexPane("• working again");
    await monitor.check();
    screens["r/codex"] = CODEX_OUT;
    await monitor.check();
    for (const room of ["r", "s"]) expect(quotaNote(db, room, ["codex"], now)).toBeUndefined();
  });

  it("warns once when a plan is nearly spent", async () => {
    roomIdle(db, { room: "r", agent: "agy", wake: { kind: "tmux-pane", id: workspaceName("r") } });
    buckets = [{ plan: "agy:gemini", left: 7.2, resetAt: now + HOUR }];
    screens["r/agy"] = agyPane("● ok");
    await monitor.check();
    await monitor.check();
    expect(said()).toHaveLength(1);
    expect(said()[0].to).toEqual(["claude"]);
    expect(said()[0].content).toMatch(/^agy has less than 8% of its quota left, until .+ claude: hand over its open work now/);
  });

  it("asks a busy agent for its handover, and leaves nothing to repeat when the plan ends", async () => {
    buckets = [{ plan: "agy:gemini", left: 7, resetAt: now + HOUR }];
    working("agy", "fixing #12");
    screens["r/agy"] = agyPane("● ok");
    await monitor.check();
    expect(said()[0].to).toEqual(["claude", "agy"]);
    expect(said()[0].content).toContain("agy: commit what you have");
    expect(said()[0].content).toContain("Its last status: fixing #12");
    roomIdle(db, { room: "r", agent: "agy", wake: { kind: "tmux-pane", id: workspaceName("r") } });
    buckets = [];
    now += 11 * 60_000;
    screens["r/agy"] = agyOut();
    await monitor.check();
    expect(said().at(-1)!.to).toEqual(["human"]);
  });

  it("prefers someone on another plan to a second instance of the same agent", async () => {
    roomIdle(db, { room: "r", agent: "agy", wake: { kind: "tmux-pane", id: workspaceName("r") } });
    roomJoin(db, { room: "r", agent: "agy-2", role: "lead" });
    roomIdle(db, { room: "r", agent: "agy-2", wake: { kind: "tmux-pane", id: workspaceName("r") } });
    buckets = [{ plan: "agy:gemini", left: 7, resetAt: now + HOUR }];
    screens["r/agy"] = agyPane("● ok");
    await monitor.check();
    expect(said()[0].to).toEqual(["claude"]);
  });

  it("tells the human when nobody else can take the work", async () => {
    db.prepare("DELETE FROM participants WHERE agent = 'claude'").run();
    buckets = [{ plan: "agy:gemini", left: 7, resetAt: now + HOUR }];
    screens["r/agy"] = agyPane("● ok");
    await monitor.check();
    expect(said()[0].to).toEqual(["human"]);
  });

  describe("a large context", () => {
    let compacted: string[];
    let inUse: boolean;
    const step = async (tokens: number, minutes = 5, agent = "claude") => {
      contexts = [{ room: "r", agent, tokens }];
      now += minutes * 60_000;
      await monitor.check();
    };
    beforeEach(() => {
      compacted = [];
      inUse = false;
      screens["r/claude"] = `● done\n${RULE}\n❯ \n${RULE}`;
      monitor = new QuotaMonitor(db, {
        panes: async () => Object.entries(screens).map(([key, text]) => ({ session: workspaceName("r"), agent: key.split("/")[1], text, inUse })),
        contexts: () => contexts,
        codexPlan: () => null,
        compact: async (pane) => (compacted.push(pane.agent), { ok: true }),
        onMessage: () => {},
        now: () => now,
      });
    });

    it("is compacted once the agent has been idle for a while, and says so", async () => {
      await step(312_000);
      expect(compacted).toEqual([]);
      await step(312_000, 6);
      await step(312_000);
      expect(compacted).toEqual(["claude"]);
      expect(said()).toEqual([]);
      await step(120_000);
      expect(said().map((m) => [m.to, m.content])).toEqual([[["human"], "Compacted claude, idle with 312k tokens of context; it has 120k now."]]);
      await step(230_000);
      expect(compacted).toHaveLength(2);
    });

    it("is reported once when compacting did not help", async () => {
      for (let i = 0; i < 9; i += 1) await step(312_000);
      expect(compacted).toHaveLength(1);
      expect(said()).toHaveLength(1);
      expect(said()[0].content).toContain("/fresh claude");
    });

    it("is left alone while the pane is in use, asking or busy, or the agent has work", async () => {
      inUse = true;
      await step(312_000, 15);
      inUse = false;
      screens["r/claude"] = " Do you want to proceed?\n ❯ 1. Yes";
      await step(312_000);
      screens["r/claude"] = "✻ Baking… (2m · esc to interrupt)\n❯ ";
      await step(312_000);
      screens["r/claude"] = "❯ ";
      roomSend(db, { room: "r", agent: "agy", message: "check this", to: ["claude"] });
      await step(312_000);
      roomSetStatus(db, { room: "r", agent: "claude", status: "working" });
      await step(312_000, 15);
      expect(compacted).toEqual([]);
    });
  });
});

it("tells a person's draft from the harness's suggestion", () => {
  expect(hasDraft("\x1b[39m❯\u00a0 \x1b[2m#1 b\x1b[0m")).toBe(false);
  expect(hasDraft("\x1b[1m›\x1b[0m\x1b[48;2;30;30;30m \x1b[2mAsk Codex to do anything\x1b[0m\x1b[48;2;30;30;30m")).toBe(false);
  expect(hasDraft("\x1b[38;5;69m>\x1b[39m")).toBe(false);
  expect(hasDraft("\x1b[39m❯\u00a0wait, also check")).toBe(true);
  expect(hasDraft("\x1b[1m›\x1b[0m\x1b[48;2;30;30;30m fix it\x1b[0m")).toBe(true);
});

it("sees a compaction in each harness's log", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "airoom-compact-"));
  const write = (file: string, agent: string, ...lines: object[]) => {
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    fs.writeFileSync(path.join(root, file), [{ content: `Join the ai-room "r" as agent "${agent}" by calling` }, ...lines].map((line) => JSON.stringify(line)).join("\n"));
  };
  write("claude/p/s.jsonl", "claude", { message: { usage: { input_tokens: 300 } } }, { type: "system", subtype: "compact_boundary", compactMetadata: { postTokens: 45 } });
  write("codex/s.jsonl", "codex", { payload: { info: { last_token_usage: { input_tokens: 200 } } } }, { payload: { info: { last_token_usage: { input_tokens: 0, total_tokens: 33 } } } });
  write("agy/s.jsonl", "agy", { input_tokens: 10, cache_read_tokens: 300 }, { type: "CHECKPOINT" });
  const sizes = recentContexts(0, { claudeDir: path.join(root, "claude"), codexDir: path.join(root, "codex"), agyDir: path.join(root, "agy") });
  expect(Object.fromEntries(sizes.map((size) => [size.agent, size.tokens]))).toEqual({ claude: 45, codex: 33, agy: 1 });
  fs.writeFileSync(
    path.join(root, "claude/p/restarted.jsonl"),
    [
      { message: { content: [{ type: "tool_use", name: "mcp__ai-room__room_idle", input: { room: "r", agent: "claude" } }] } },
      { message: { usage: { input_tokens: 77 } } },
    ].map((line) => JSON.stringify(line)).join("\n")
  );
  fs.utimesSync(path.join(root, "claude/p/s.jsonl"), 1, 1);
  expect(recentContexts(0, { claudeDir: path.join(root, "claude"), codexDir: path.join(root, "codex"), agyDir: path.join(root, "agy") }).find((size) => size.agent === "claude")?.tokens).toBe(77);
  fs.rmSync(root, { recursive: true });
});

it("reads the latest context of each harness from its log", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "airoom-ctx-"));
  const write = (file: string, agent: string, ...lines: object[]) => {
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    const launch = { content: `Join the ai-room "r" as agent "${agent}" by calling room_join` };
    fs.writeFileSync(path.join(root, file), [launch, ...lines].map((line) => JSON.stringify(line)).join("\n"));
  };
  write("claude/p/s.jsonl", "claude", { message: { usage: { input_tokens: 1, cache_read_input_tokens: 90, cache_creation_input_tokens: 9 } } }, { isSidechain: true, message: { usage: { input_tokens: 5 } } });
  write("codex/2026/12/17/s.jsonl", "codex", { payload: { info: { last_token_usage: { input_tokens: 70 } } } }, { payload: { info: null, note: "no _tokens here" } });
  write("agy/id/.system_generated/logs/transcript.jsonl", "agy", { input_tokens: 10, cache_read_tokens: 40 }, { input_tokens: 5, cache_read_tokens: 60 });
  const sizes = recentContexts(0, { claudeDir: path.join(root, "claude"), codexDir: path.join(root, "codex"), agyDir: path.join(root, "agy") });
  expect(Object.fromEntries(sizes.map((size) => [size.agent, size.tokens]))).toEqual({ claude: 100, codex: 70, agy: 65 });
  fs.rmSync(root, { recursive: true });
});

it("takes codex's newest measure, and none once the plan is spent", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "airoom-plan-"));
  const log = (name: string, timestamp: string, primary: object | null) =>
    fs.writeFileSync(path.join(dir, name), `${JSON.stringify({ timestamp, payload: { rate_limits: { primary } } })}\n`);
  log("a.jsonl", "2026-12-17T19:00:00Z", { used_percent: 3, resets_at: 1798134601 });
  log("b.jsonl", "2026-12-17T17:00:00Z", null);
  expect(codexPlan(dir)).toEqual({ plan: "codex", left: 97, resetAt: 1798134601000 });
  log("b.jsonl", "2026-12-17T20:00:00Z", null);
  expect(codexPlan(dir)).toBeNull();
  fs.rmSync(dir, { recursive: true });
});
