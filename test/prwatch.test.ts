import { beforeEach, describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type Database from "better-sqlite3";
import { openDb } from "../src/db/index.js";
import { roomIdle, roomJoin, roomListen, roomWho } from "../src/store.js";
import { autoWatchPrs, listPrWatches, parsePr, pollPrWatches, snapshotFromGraphql, watchPr, type PrSnapshot } from "../src/prwatch.js";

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
    expect(parsePr("https://github.com/acme/backend/pull/2162")).toEqual({ repo: "acme/backend", number: 2162 });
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

  it("says what still blocks the merge and how to clear it", async () => {
    watchPr(db, { room: "r", agent: "claude", repo: "o/r", number: 1 });
    await poll();
    current = {
      ...base,
      pending: 0,
      mergeState: "BEHIND",
      failing: ["Preflight"],
      failingChecks: [{ name: "Preflight", url: "https://ci/1" }],
      openThreads: ["a.ts [bot]: Bloqueante deadlock"],
    };
    await poll();
    const [message] = inbox("claude");
    expect(message).toContain("behind its base");
    expect(message).toContain("rebase onto it and push with --force-with-lease");
    expect(message).toContain("Preflight (https://ci/1)");
    expect(message).toContain("- a.ts [bot]: Bloqueante deadlock");
  });

  it("nudges a PR stuck on one head, then calls the human, then waits for a push", async () => {
    let clock = 0;
    const tick = (minutes: number) => {
      clock += minutes * 60000;
      return pollPrWatches(db, async () => current, (room) => woken.push(room), { now: () => clock });
    };
    current = { ...base, head: "aaa", pending: 0, mergeable: "CONFLICTING" };
    watchPr(db, { room: "r", agent: "claude", repo: "o/r", number: 1 });
    await tick(0);
    await tick(10);
    expect(inbox("claude")).toEqual([]);
    await tick(50);
    expect(inbox("claude")[0]).toContain("has not moved for 60 min on aaa");
    await tick(10);
    expect(inbox("claude")).toEqual([]);
    await tick(50);
    await tick(50);
    const [second, escalation] = roomListen(db, { room: "r", agent: "claude" });
    expect(second.content).toContain("Act on it now");
    expect(escalation.content).toContain("human, it needs you");
    expect(escalation.to).toEqual(["claude", "human"]);
    await tick(100);
    expect(inbox("claude")).toEqual([]);

    current = { ...current, head: "bbb" };
    await tick(1);
    await tick(50);
    expect(inbox("claude")[0]).toContain("on bbb");
  });

  it("announces a conflict once, though GitHub forgets it after every merge into the base", async () => {
    watchPr(db, { room: "r", agent: "claude", repo: "o/r", number: 1 });
    current = { ...base, head: "a" };
    await poll();
    for (const mergeable of ["CONFLICTING", "UNKNOWN", "CONFLICTING", "UNKNOWN", "CONFLICTING"]) {
      current = { ...current, mergeable };
      await poll();
    }
    expect(inbox("claude")).toHaveLength(1);
    for (const mergeable of ["MERGEABLE", "CONFLICTING"]) {
      current = { ...current, mergeable };
      await poll();
    }
    expect(inbox("claude")).toHaveLength(1);
  });

  it("tells the human, not the agent, when only a review is missing", async () => {
    let clock = 0;
    const tick = (minutes: number) => {
      clock += minutes * 60000;
      return pollPrWatches(db, async () => current, () => {}, { now: () => clock });
    };
    watchPr(db, { room: "r", agent: "claude", repo: "o/r", number: 1 });
    current = { ...base, head: "a", pending: 0 };
    await tick(0);
    for (let i = 0; i < 5; i += 1) await tick(50);
    const sent = roomListen(db, { room: "r", agent: "claude" });
    expect(sent.map((m) => m.to)).toEqual([["human"]]);
    expect(sent[0].content).toContain("has waited 50 min for a human review");

    current = { ...current, reviewDecision: "APPROVED", reviews: 1 };
    await tick(3);
    const [approved] = roomListen(db, { room: "r", agent: "claude" });
    expect(approved.to).toEqual(["claude"]);
    expect(approved.content).toContain("approved, green and mergeable");
  });

  it("hands a PR over when its agent is out of quota", async () => {
    roomIdle(db, { room: "r", agent: "codex", wake: { kind: "codex-queue", id: "00000000-1111-2222-3333-444444444444" } });
    watchPr(db, { room: "r", agent: "claude", repo: "o/r", number: 1 });
    await poll();
    db.prepare("UPDATE participants SET quota_until = ? WHERE agent = 'claude'").run(Date.now() + 3_600_000);
    current = { ...base, reviewDecision: "APPROVED", pending: 0 };
    await poll();
    expect(roomListen(db, { room: "r", agent: "codex" })[0].to).toEqual(["codex"]);
    expect(listPrWatches(db, "r")[0].agent).toBe("codex");
  });

  it("asks for the whole review backlog when a review bot opens a thread", async () => {
    watchPr(db, { room: "r", agent: "claude", repo: "o/r", number: 1 });
    await poll();
    current = { ...base, openThreads: ["a.ts [github-actions]: Bloqueante deadlock"] };
    await poll();
    expect(inbox("claude")[0]).toContain("run the same review locally over the whole branch");
  });

  it("warns when a ready PR gets pushes closer than a CI run, not a draft", async () => {
    let clock = 0;
    const tick = (minutes: number) => {
      clock += minutes * 60000;
      return pollPrWatches(db, async () => current, () => {}, { now: () => clock });
    };
    watchPr(db, { room: "r", agent: "claude", repo: "o/r", number: 1 });
    current = { ...base, head: "a", draft: true };
    await tick(0);
    current = { ...current, head: "b" };
    await tick(5);
    expect(inbox("claude")).toEqual([]);
    current = { ...current, head: "c", draft: false };
    await tick(5);
    inbox("claude");
    current = { ...current, head: "d" };
    await tick(10);
    expect(inbox("claude")[0]).toContain("pushed again 10 min after the previous push");
    current = { ...current, head: "e" };
    await tick(40);
    expect(inbox("claude")).toEqual([]);
  });

  it("hands a watch to an agent that can still be woken when its owner has left", async () => {
    let clock = 0;
    const tick = (minutes: number) => {
      clock += minutes * 60000;
      return pollPrWatches(db, async () => current, () => {}, { now: () => clock });
    };
    current = { ...base, head: "aaa", pending: 0, mergeable: "CONFLICTING" };
    watchPr(db, { room: "r", agent: "claude", repo: "o/r", number: 1 });
    db.prepare(`UPDATE participants SET status = 'done', wake_kind = NULL, wake_id = NULL WHERE agent = 'claude'`).run();
    db.prepare(`UPDATE participants SET wake_kind = 'codex-queue', wake_id = 'q1' WHERE agent = 'codex'`).run();
    await tick(0);
    await tick(50);
    expect(listPrWatches(db, "r")[0].agent).toBe("codex");
    expect(roomListen(db, { room: "r", agent: "codex" }).map((m) => m.to)).toEqual([["codex"]]);
  });

  it("tells the agent once a PR is ready for the merge queue, and stays quiet while queued", async () => {
    watchPr(db, { room: "r", agent: "claude", repo: "o/r", number: 7 });
    await poll();
    current = { ...base, pending: 0, reviewDecision: "APPROVED", mergeState: "BEHIND" };
    await poll();
    const [readyMessage] = inbox("claude");
    expect(readyMessage).toContain("gh pr merge 7 --repo o/r");
    expect(readyMessage).not.toContain("rebase");
    current = { ...current, queued: true };
    await poll();
    expect(inbox("claude")).toEqual([]);
  });

  it("follows a repository's own steps from config.json", async () => {
    const config = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "prsteps-")), "config.json");
    fs.writeFileSync(config, JSON.stringify({ prSteps: { "acme/": { conflict: "hold reviews, rebase and push once", ready: "hand the merge to a person" } } }));
    process.env.AI_ROOM_CONFIG = config;
    try {
      watchPr(db, { room: "r", agent: "claude", repo: "acme/api", number: 7 });
      await poll();
      current = { ...base, pending: 0, mergeable: "CONFLICTING" };
      await poll();
      expect(inbox("claude")[0]).toContain("hold reviews, rebase and push once");
      current = { ...base, pending: 0, reviewDecision: "APPROVED" };
      await poll();
      const [readyMessage] = inbox("claude");
      expect(readyMessage).toContain("hand the merge to a person");
      expect(readyMessage).not.toContain("gh pr merge");
    } finally {
      delete process.env.AI_ROOM_CONFIG;
    }
  });

  it("follows a PR link an agent posts, unless it is closed or someone else's", async () => {
    autoWatchPrs(db, { room: "r", agent: "codex", message: "PR: https://github.com/o/r/pull/5 and https://github.com/o/r/pull/6 and https://github.com/o/r/pull/8" });
    autoWatchPrs(db, { room: "r", agent: "github", message: "https://github.com/o/r/pull/9" });
    expect(listPrWatches(db, "r").map((w) => [w.agent, w.number])).toEqual([["codex", 5], ["codex", 6], ["codex", 8]]);
    const byNumber: Record<number, PrSnapshot> = {
      5: { ...base, author: "me" },
      6: { ...base, author: "someone" },
      8: { ...base, author: "me", state: "MERGED" },
    };
    await pollPrWatches(db, async (_repo, n) => byNumber[n], () => {}, { viewer: "me" });
    expect(listPrWatches(db, "r").map((w) => w.number)).toEqual([5]);
    expect(inbox("codex")).toEqual([]);

    watchPr(db, { room: "r", agent: "claude", repo: "o/r", number: 5 });
    autoWatchPrs(db, { room: "r", agent: "codex", message: "https://github.com/o/r/pull/5" });
    expect(listPrWatches(db, "r")[0].agent).toBe("claude");
  });

  it("builds a snapshot from GitHub's GraphQL answer", () => {
    const snapshot = snapshotFromGraphql({
      state: "OPEN",
      reviewDecision: null,
      mergeable: "MERGEABLE",
      mergeStateStatus: "BEHIND",
      headRefOid: "abc",
      isInMergeQueue: false,
      author: { login: "me" },
      reviews: { totalCount: 2 },
      comments: { totalCount: 3 },
      reviewThreads: {
        nodes: [
          { isResolved: true, path: "x.ts", comments: { nodes: [{ author: { login: "a" }, body: "done" }] } },
          { isResolved: false, path: "y.ts", comments: { nodes: [{ author: { login: "bot" }, body: "<!-- k -->\n**Bloqueante** · lock order" }] } },
        ],
      },
      commits: {
        nodes: [{ commit: { statusCheckRollup: { contexts: { nodes: [
          { __typename: "CheckRun", name: "Lint", status: "COMPLETED", conclusion: "FAILURE", detailsUrl: "https://ci/l" },
          { __typename: "CheckRun", name: "Build", status: "IN_PROGRESS", conclusion: null },
          { __typename: "StatusContext", context: "deploy", state: "SUCCESS", targetUrl: null },
        ] } } } }],
      },
    });
    expect(snapshot).toMatchObject({
      mergeState: "BEHIND",
      head: "abc",
      reviews: 2,
      comments: 3,
      failing: ["Lint"],
      failingChecks: [{ name: "Lint", url: "https://ci/l" }],
      pending: 1,
      openThreads: ["y.ts [bot]: Bloqueante · lock order"],
    });
  });

  it("counts only the newest run of each check", () => {
    const snapshot = snapshotFromGraphql({
      state: "OPEN",
      reviewDecision: null,
      mergeable: "MERGEABLE",
      mergeStateStatus: "BLOCKED",
      headRefOid: "abc",
      isInMergeQueue: false,
      author: { login: "me" },
      reviews: { totalCount: 0 },
      comments: { totalCount: 0 },
      reviewThreads: { nodes: [] },
      commits: {
        nodes: [{ commit: { statusCheckRollup: { contexts: { nodes: [
          { __typename: "CheckRun", name: "Lint", status: "COMPLETED", conclusion: "CANCELLED", startedAt: "2026-12-09T01:00:00Z" },
          { __typename: "CheckRun", name: "Lint", status: "COMPLETED", conclusion: "SUCCESS", startedAt: "2026-12-09T01:05:00Z" },
          { __typename: "CheckRun", name: "Build", status: "COMPLETED", conclusion: "SUCCESS", startedAt: "2026-12-09T01:00:00Z" },
          { __typename: "CheckRun", name: "Build", status: "COMPLETED", conclusion: "FAILURE", startedAt: "2026-12-09T01:05:00Z" },
        ] } } } }],
      },
    });
    expect(snapshot).toMatchObject({ failing: ["Build"], pending: 0 });
  });

  it("keeps watching through a failed fetch", async () => {
    watchPr(db, { room: "r", agent: "claude", repo: "o/r", number: 1 });
    await pollPrWatches(db, async () => { throw new Error("gh down"); }, () => {});
    expect(listPrWatches(db, "r")).toHaveLength(1);
  });
});
