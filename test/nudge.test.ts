import type Database from "better-sqlite3";
import { beforeEach, describe, expect, it } from "vitest";
import { openDb } from "../src/db/index.js";
import { Nudger } from "../src/nudge.js";
import { workspaceName } from "../src/session.js";
import { roomJoin, roomSend, roomSetStatus } from "../src/store.js";

const BUSY = (time: string) => `• Running tests\n• Working (${time} • esc to interrupt)\n  └ Tip: number ${time}\n› Ask Codex to do anything`;
const CUT = "■ Conversation interrupted - use /feedback\n› Ask Codex to do anything";
const QUIET = "Done for now.\n❯ ";

describe("bringing back agents the ordinary wake cannot reach", () => {
  let db: Database.Database;
  let now: number;
  let screens: Record<string, string>;
  let inUse: boolean;
  let keys: string[];
  let nudger: Nudger;
  const MINUTE = 60_000;
  const human = (message: string, to?: string[]) => roomSend(db, { room: "r", agent: "human", message, to, origin: "human" });
  const after = async (ms: number) => {
    now += ms;
    return nudger.check();
  };

  beforeEach(() => {
    db = openDb(":memory:");
    now = Date.now();
    screens = {};
    keys = [];
    inUse = false;
    roomJoin(db, { room: "r", agent: "human" });
    roomJoin(db, { room: "r", agent: "claude", role: "lead" });
    roomJoin(db, { room: "r", agent: "codex" });
    for (const agent of ["claude", "codex"]) roomSetStatus(db, { room: "r", agent, status: "working" });
    nudger = new Nudger(db, {
      panes: async () => Object.entries(screens).map(([agent, text]) => ({ session: workspaceName("r"), agent, text, paneId: `%${agent}`, inUse })),
      paste: (pane, text) => (keys.push(`${pane} ${text}`), { ok: true }),
      escape: (pane) => (keys.push(`${pane} ESC`), { ok: true }),
      settle: async () => undefined,
      now: () => now,
    });
  });

  it("hands the human's words to an agent stopped with Esc, once", async () => {
    screens.codex = CUT;
    human("volta e faz X", ["codex"]);
    await after(0);
    await after(15_000);
    await after(15_000);
    expect(keys).toHaveLength(1);
    expect(keys[0]).toContain("volta e faz X");
    expect(keys[0]).not.toContain("ESC");
  });

  it("leaves an agent the human stopped alone when a teammate calls it", async () => {
    screens.codex = CUT;
    roomSend(db, { room: "r", agent: "claude", message: "continua", to: ["codex"] });
    await after(0);
    await after(MINUTE);
    expect(keys).toEqual([]);
    human("pode voltar", ["codex"]);
    await after(15_000);
    expect(keys).toHaveLength(1);
  });

  it("brings back a silent agent that ended its turn without room_idle", async () => {
    screens.claude = QUIET;
    roomSend(db, { room: "r", agent: "codex", message: "revisa?", to: ["claude"] });
    await after(0);
    await after(15_000);
    expect(keys).toHaveLength(1);
  });

  it("cuts a codex wait only after its screen stood still", async () => {
    screens.codex = BUSY("1m 0s");
    roomSend(db, { room: "r", agent: "claude", message: "ordem nova", to: ["codex"] });
    await after(0);
    screens.codex = BUSY("4m 0s");
    await after(4 * MINUTE);
    expect(keys).toEqual([]);
    screens.codex = BUSY("6m 0s");
    await after(2 * MINUTE);
    expect(keys[0]).toBe("%codex ESC");
    expect(keys[1]).toContain("keep running");
    await after(10 * MINUTE);
    expect(keys).toHaveLength(2);
  });

  it("sees through what a waiting codex redraws at each poll", async () => {
    const body = Array.from({ length: 12 }, (_, i) => `line ${i}`);
    roomSend(db, { room: "r", agent: "claude", message: "ordem nova", to: ["codex"] });
    screens.codex = [...body, "• Working (5m 09s • esc to interrupt)", "› Ask Codex to do anything"].join("\n");
    await after(0);
    screens.codex = [...body.slice(1), "", "• Waiting for background terminal (5m 11s • esc to interrupt) · /ps to view", "  └ sleep 877", "› Ask Codex to do anything"].join("\n");
    await after(3 * MINUTE);
    await after(3 * MINUTE);
    expect(keys[0]).toBe("%codex ESC");
  });

  it("does not cut a codex that is making progress, or a claude", async () => {
    roomSend(db, { room: "r", agent: "human", message: "oi", to: ["codex", "claude"], origin: "human" });
    for (let i = 0; i < 12; i += 1) {
      screens = { codex: `step ${i}\n${BUSY(`${i}m 0s`)}`, claude: "✻ Perambulating… (11m 14s · ↓ 12.4k tokens)" };
      await after(MINUTE);
    }
    expect(keys).toEqual([]);
  });

  it("never types over a draft or a permission prompt", async () => {
    human("oi", ["codex"]);
    screens.codex = "Would you like to run this?\n› Yes";
    await after(0);
    await after(10 * MINUTE);
    screens.codex = CUT;
    inUse = true;
    await after(MINUTE);
    await after(MINUTE);
    expect(keys).toEqual([]);
  });
});
