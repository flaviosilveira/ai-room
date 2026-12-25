import { describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import path from "node:path";
import { openDb } from "../src/db/index.js";
import { planSay } from "../src/say.js";
import { mentionedAgents, openQuestions, roomJoin, roomMandate, roomSend } from "../src/store.js";

const plan = (...argv: string[]) => planSay(argv, ["a", "b"], (room) => room === "a");

describe("ai-room say", () => {
  it("reaches one room, or every open one", () => {
    expect(plan("a", "oi")).toEqual({ rooms: ["a"], message: "oi" });
    expect(plan("--all", "oi")).toEqual({ rooms: ["a", "b"], message: "oi\n\n[ALL ROOMS]" });
    for (const argv of [[], ["a"], ["--all"], ["--al", "oi"], ["typo", "oi"]]) expect(plan(...argv)).toHaveProperty("error");
    expect(planSay(["--all", "oi"], [], () => true)).toHaveProperty("error");
  });

  it("answers no question and approves no plan when it goes to every room", () => {
    const db = openDb(":memory:");
    for (const agent of ["human", "claude"]) roomJoin(db, { room: "a", agent });
    roomSend(db, { room: "a", agent: "claude", message: "[FOR YOU #1] [PLAN] Do it all?", ifNoAnswer: "plan" });
    const human = (argv: string[]) => {
      const { message } = plan(...argv) as { message: string };
      roomSend(db, { room: "a", agent: "human", origin: "human", message });
      return message;
    };
    human(["--all", "ok, pode seguir"]);
    human(["--all", "#1 sim"]);
    expect(openQuestions(db, "a")).toHaveLength(1);
    expect(roomMandate(db, "a")).toBeFalsy();
    expect(mentionedAgents(db, "a", (plan("--all", "@claude para") as { message: string }).message)).toEqual(["claude"]);
    human(["a", "ok, pode seguir"]);
    expect(openQuestions(db, "a")).toHaveLength(0);
  });

  it("refuses an agent's shell and anything that is not a terminal", () => {
    const run = spawnSync(process.execPath, ["--import", "tsx", path.join(process.cwd(), "src", "cli.ts"), "say", "--all", "oi"], {
      env: { ...process.env, AI_ROOM_DB_PATH: ":memory:", AI_ROOM_AGENT: "claude" },
      encoding: "utf8",
    });
    expect(run.status).toBe(1);
    expect(run.stderr).toMatch(/run it yourself/);
  });
});
