import { beforeEach, describe, expect, it } from "vitest";
import type Database from "better-sqlite3";
import { openDb } from "../src/db/index.js";
import { roomJoin, roomListen, roomWho } from "../src/store.js";
import { listPrWatches, parsePr, pollPrWatches, watchPr, type PrSnapshot } from "../src/prwatch.js";

const base: PrSnapshot = { state: "OPEN", reviewDecision: "REVIEW_REQUIRED", mergeable: "MERGEABLE", reviews: 0, comments: 0, failing: [], pending: 1 };

describe("pull request watches", () => {
  let db: Database.Database;
  let current: PrSnapshot;
  let woken: string[];
  const poll = () => pollPrWatches(db, async () => current, (room) => woken.push(room));
  const inbox = (agent: string) => roomListen(db, { room: "r", agent }).map((m) => m.content);

  beforeEach(() => {
    db = openDb(":memory:");
    roomJoin(db, { room: "r", agent: "claude" });
    roomJoin(db, { room: "r", agent: "codex" });
    current = base;
    woken = [];
  });

  it("reads a PR from its URL or from a number and repo", () => {
    expect(parsePr("https://github.com/ePrep/backend/pull/2162")).toEqual({ repo: "ePrep/backend", number: 2162 });
    expect(parsePr("#12", "o/r")).toEqual({ repo: "o/r", number: 12 });
    expect(() => parsePr(12)).toThrow();
  });

  it("stays quiet on the first look and while nothing changes", async () => {
    watchPr(db, { room: "r", agent: "claude", repo: "o/r", number: 1 });
    await poll();
    await poll();
    expect(woken).toEqual([]);
    expect(inbox("claude")).toEqual([]);
  });

  it("wakes only the watching agent with what changed, and stops once merged", async () => {
    watchPr(db, { room: "r", agent: "claude", repo: "o/r", number: 1 });
    await poll();
    current = { ...base, comments: 2, mergeable: "CONFLICTING", failing: ["lint"], pending: 0 };
    await poll();
    expect(woken).toEqual(["r"]);
    const [message] = inbox("claude");
    expect(message).toContain("o/r#1 changed: 2 new comment(s); conflicts with its base; CI failing: lint");
    expect(roomListen(db, { room: "r", agent: "codex" })[0].to).toEqual(["claude"]);
    expect(roomWho(db, { room: "r" }).find((p) => p.agent === "github")?.active).toBe(false);

    current = { ...current, state: "MERGED" };
    await poll();
    expect(inbox("claude")[0]).toContain("o/r#1 is MERGED; no longer watching it.");
    expect(listPrWatches(db, "r")).toEqual([]);
  });

  it("keeps watching through a failed fetch", async () => {
    watchPr(db, { room: "r", agent: "claude", repo: "o/r", number: 1 });
    await pollPrWatches(db, async () => { throw new Error("gh down"); }, () => {});
    expect(listPrWatches(db, "r")).toHaveLength(1);
  });
});
