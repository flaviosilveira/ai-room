import { execFile } from "node:child_process";
import type Database from "better-sqlite3";
import { roomSend } from "./store.js";

/**
 * An idle agent sleeps until its room gets a message, so nothing on GitHub
 * reaches it by itself. The server polls the pull requests agents asked it to
 * follow and, when one changes, wakes only that agent with what changed.
 */

export const PR_POLL_MS = Number(process.env.AI_ROOM_PR_POLL_MS) || 3 * 60 * 1000;
export const GITHUB_AGENT = "github";

export interface PrSnapshot {
  state: string;
  reviewDecision: string;
  mergeable: string;
  reviews: number;
  comments: number;
  failing: string[];
  pending: number;
}

interface WatchRow {
  room: string;
  agent: string;
  repo: string;
  number: number;
  snapshot: string | null;
}

export type FetchPr = (repo: string, number: number) => Promise<PrSnapshot>;

export function parsePr(pr: string | number, repo?: string): { repo: string; number: number } {
  const url = String(pr).match(/github\.com\/([^/]+\/[^/]+)\/pull\/(\d+)/);
  if (url) return { repo: url[1], number: Number(url[2]) };
  const number = Number(String(pr).replace(/^#/, ""));
  if (!Number.isInteger(number) || number <= 0 || !repo || !/^[^/\s]+\/[^/\s]+$/.test(repo)) {
    throw new Error("pass the PR's URL, or its number with repo as owner/name");
  }
  return { repo, number };
}

export function watchPr(db: Database.Database, params: { room: string; agent: string; repo: string; number: number }): void {
  if (!db.prepare(`SELECT 1 FROM rooms WHERE name = ?`).get(params.room)) {
    throw new Error(`Room "${params.room}" does not exist.`);
  }
  db.prepare(
    `INSERT INTO pr_watches (room, agent, repo, number, snapshot, created_at) VALUES (?, ?, ?, ?, NULL, ?)
     ON CONFLICT (room, repo, number) DO UPDATE SET agent = excluded.agent`
  ).run(params.room, params.agent, params.repo, params.number, Date.now());
}

export function unwatchPr(db: Database.Database, params: { room: string; repo: string; number: number }): boolean {
  return db.prepare(`DELETE FROM pr_watches WHERE room = ? AND repo = ? AND number = ?`).run(params.room, params.repo, params.number).changes > 0;
}

export function listPrWatches(db: Database.Database, room: string): Array<{ agent: string; repo: string; number: number }> {
  return db.prepare(`SELECT agent, repo, number FROM pr_watches WHERE room = ? ORDER BY created_at`).all(room) as Array<{ agent: string; repo: string; number: number }>;
}

export function describeChange(before: PrSnapshot, after: PrSnapshot): string[] {
  const changes: string[] = [];
  if (after.state !== before.state) changes.push(`state ${after.state}`);
  if (after.comments > before.comments) changes.push(`${after.comments - before.comments} new comment(s)`);
  if (after.reviews > before.reviews) changes.push(`${after.reviews - before.reviews} new review(s)`);
  if (after.reviewDecision !== before.reviewDecision && after.reviewDecision) changes.push(`review decision ${after.reviewDecision}`);
  if (after.mergeable !== before.mergeable && after.mergeable === "CONFLICTING") changes.push("conflicts with its base");
  const newlyFailing = after.failing.filter((name) => !before.failing.includes(name));
  if (newlyFailing.length) changes.push(`CI failing: ${newlyFailing.join(", ")}`);
  if (!after.failing.length && !after.pending && (before.failing.length || before.pending)) changes.push("CI green");
  return changes;
}

export async function pollPrWatches(
  db: Database.Database,
  fetchPr: FetchPr,
  onMessage: (room: string) => void
): Promise<void> {
  const watches = db.prepare(`SELECT room, agent, repo, number, snapshot FROM pr_watches`).all() as WatchRow[];
  for (const watch of watches) {
    let after: PrSnapshot;
    try {
      after = await fetchPr(watch.repo, watch.number);
    } catch {
      continue;
    }
    const before = watch.snapshot ? (JSON.parse(watch.snapshot) as PrSnapshot) : null;
    const done = after.state === "MERGED" || after.state === "CLOSED";
    const changes = before ? describeChange(before, after) : [];
    if (changes.length || (done && !before)) {
      const label = `${watch.repo}#${watch.number}`;
      const text = done
        ? `${label} is ${after.state}; no longer watching it.`
        : `${label} changed: ${changes.join("; ")}. Check it (gh pr view ${watch.number} --repo ${watch.repo}) and act under the project's PR rules.`;
      try {
        roomSend(db, { room: watch.room, agent: GITHUB_AGENT, message: text, to: [watch.agent] });
        onMessage(watch.room);
      } catch {
        // The room is gone: the watch goes with it.
        unwatchPr(db, watch);
        continue;
      }
    }
    if (done) {
      unwatchPr(db, watch);
    } else {
      db.prepare(`UPDATE pr_watches SET snapshot = ? WHERE room = ? AND repo = ? AND number = ?`).run(
        JSON.stringify(after), watch.room, watch.repo, watch.number
      );
    }
  }
}

interface GhPr {
  state: string;
  reviewDecision: string | null;
  mergeable: string;
  reviews: unknown[];
  comments: unknown[];
  statusCheckRollup: Array<{ name?: string; context?: string; status?: string; conclusion?: string; state?: string }>;
}

export const ghFetchPr: FetchPr = (repo, number) =>
  new Promise((resolve, reject) => {
    execFile(
      "gh",
      ["pr", "view", String(number), "--repo", repo, "--json", "state,reviewDecision,mergeable,reviews,comments,statusCheckRollup"],
      { timeout: 30_000 },
      (error, stdout) => {
        if (error) return reject(error);
        try {
          const pr = JSON.parse(stdout) as GhPr;
          const checks = pr.statusCheckRollup ?? [];
          const outcome = (c: GhPr["statusCheckRollup"][number]) => c.conclusion || c.state || "";
          resolve({
            state: pr.state,
            reviewDecision: pr.reviewDecision ?? "",
            mergeable: pr.mergeable,
            reviews: pr.reviews?.length ?? 0,
            comments: pr.comments?.length ?? 0,
            failing: checks
              .filter((c) => ["FAILURE", "ERROR", "TIMED_OUT", "CANCELLED", "ACTION_REQUIRED"].includes(outcome(c)))
              .map((c) => c.name || c.context || "?"),
            pending: checks.filter((c) => (c.status && c.status !== "COMPLETED") || outcome(c) === "PENDING").length,
          });
        } catch (parseError) {
          reject(parseError);
        }
      }
    );
  });
