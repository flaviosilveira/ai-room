import { beforeEach, describe, expect, it } from "vitest";
import type Database from "better-sqlite3";
import { openDb } from "../src/db/index.js";
import { FRESH_UNSUMMARIZED, freshAgent, type FreshPane } from "../src/fresh.js";
import { agentEnv } from "../src/invite.js";
import { roomHistory, roomIdle, roomJoin, roomSend, roomSetStatus, roomSetSummary, roomWho } from "../src/store.js";

describe("starting an agent over with an empty context", () => {
  let db: Database.Database;
  let screen: string;
  let did: string[];
  const pane: FreshPane = {
    text: () => screen,
    clear: async () => (did.push("/clear"), (screen = "❯ "), { ok: true }),
    paste: (text) => (did.push(text), { ok: true }),
    wait: async () => {},
  };
  const talk = (times: number) => {
    for (let i = 0; i < times; i += 1) roomSend(db, { room: "r", agent: "codex", message: `step ${i}`, to: ["human"] });
  };
  const fresh = (agent = "claude", force = false) => freshAgent(db, "r", agent, { pane, force });

  beforeEach(() => {
    db = openDb(":memory:");
    screen = "● done\n❯ ";
    did = [];
    roomJoin(db, { room: "r", agent: "claude", role: "lead" });
    roomJoin(db, { room: "r", agent: "codex" });
    roomIdle(db, { room: "r", agent: "claude", wake: { kind: "tmux-pane", id: "airoom-r-abcdef1234" } });
  });

  it("clears it, then sends it back to the room", async () => {
    roomSetSummary(db, { room: "r", agent: "claude", summary: "slice 1 is next" });
    roomIdle(db, { room: "r", agent: "claude", wake: { kind: "tmux-pane", id: "airoom-r-abcdef1234" } });
    talk(3);
    expect((await fresh()).ok).toBe(true);
    expect(did).toHaveLength(2);
    expect(did[0]).toBe("/clear");
    expect(did[1]).toContain('Join the ai-room "r" as agent "claude"');
    expect(did[1]).toContain("where you left off");
    expect(roomWho(db, { room: "r" }).find((p) => p.agent === "claude")!.status).toBe("working");
  });

  it("asks the lead for a summary that is missing or far behind, and can be told to skip it", async () => {
    talk(FRESH_UNSUMMARIZED + 1);
    const result = await fresh();
    expect(result).toMatchObject({ ok: false, asked: true });
    expect(did).toEqual([]);
    const asked = roomHistory(db, { room: "r" }).find((m) => m.agent === "ai-room")!;
    expect(asked.to).toEqual(["claude"]);
    expect((await fresh("claude", true)).ok).toBe(true);
  });

  it("leaves alone an agent that is busy, asking, out of quota or unknown", async () => {
    expect((await fresh("codex")).detail).toMatch(/in the middle/);
    expect((await fresh("nobody")).detail).toMatch(/no agent/);
    screen = " Do you want to proceed?\n ❯ 1. Yes";
    expect((await fresh("claude", true)).detail).toMatch(/waiting on a question/);
    screen = "✻ Baking… (2m · esc to interrupt)\n❯ ";
    expect((await fresh("claude", true)).detail).toMatch(/in the middle/);
    screen = "❯ ";
    db.prepare("UPDATE participants SET quota_until = ? WHERE agent = 'claude'").run(Date.now() + 3_600_000);
    expect((await fresh("claude", true)).detail).toMatch(/out of quota/);
    roomSetStatus(db, { room: "r", agent: "claude", status: "working" });
    expect(did).toEqual([]);
  });
});

it("has claude and agy compact early, unless told otherwise", () => {
  expect(agentEnv("r", "claude-2").CLAUDE_CODE_AUTO_COMPACT_WINDOW).toBe("200000");
  expect(agentEnv("r", "agy").AGY_CLI_AUTO_COMPACT_OVERRIDE).toBe("150K");
  expect(Object.keys(agentEnv("r", "codex")).join()).not.toMatch(/COMPACT/);
  process.env.CLAUDE_CODE_AUTO_COMPACT_WINDOW = "300000";
  try {
    expect(agentEnv("r", "claude").CLAUDE_CODE_AUTO_COMPACT_WINDOW).toBe("300000");
  } finally {
    delete process.env.CLAUDE_CODE_AUTO_COMPACT_WINDOW;
  }
});
