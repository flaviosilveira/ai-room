import { execFile } from "node:child_process";
import type Database from "better-sqlite3";
import { reachableAgent, roomSend } from "./store.js";

/**
 * An idle agent sleeps until its room gets a message, so nothing on GitHub
 * reaches it by itself. The server polls the pull requests agents follow and
 * wakes only the watching agent: when one changes, and again when one sits
 * blocked on the same head for too long, which is how PRs used to stall.
 */

export const PR_POLL_MS = Number(process.env.AI_ROOM_PR_POLL_MS) || 3 * 60 * 1000;
export const PR_STALL_MS = Number(process.env.AI_ROOM_PR_STALL_MS) || 45 * 60 * 1000;
/** Nudges on one head before the human is called in; after that, silence until a push. */
/** Two pushes to a ready PR closer than this restart CI before it could finish. */
export const PR_PUSH_BATCH_MS = 30 * 60000;

export const PR_NUDGES_BEFORE_HUMAN = 2;
export const GITHUB_AGENT = "github";

export interface FailingCheck {
  name: string;
  url: string;
}

export interface PrSnapshot {
  state: string;
  reviewDecision: string;
  mergeable: string;
  /** CLEAN, BEHIND, DIRTY, BLOCKED, UNSTABLE, UNKNOWN... "" when unknown to the fetcher. */
  mergeState?: string;
  head?: string;
  queued?: boolean;
  draft?: boolean;
  author?: string;
  reviews: number;
  comments: number;
  failing: string[];
  failingChecks?: FailingCheck[];
  pending: number;
  /** Excerpts of the unresolved review threads. */
  openThreads?: string[];
}

interface WatchRow {
  room: string;
  agent: string;
  repo: string;
  number: number;
  snapshot: string | null;
  auto: number;
  head_since: number | null;
  nudged_at: number | null;
  nudges: number;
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

function ensureRoomExists(db: Database.Database, room: string): void {
  if (!db.prepare(`SELECT 1 FROM rooms WHERE name = ?`).get(room)) {
    throw new Error(`Room "${room}" does not exist.`);
  }
}

export function watchPr(db: Database.Database, params: { room: string; agent: string; repo: string; number: number }): void {
  ensureRoomExists(db, params.room);
  db.prepare(
    `INSERT INTO pr_watches (room, agent, repo, number, snapshot, created_at) VALUES (?, ?, ?, ?, NULL, ?)
     ON CONFLICT (room, repo, number) DO UPDATE SET agent = excluded.agent, auto = 0`
  ).run(params.room, params.agent, params.repo, params.number, Date.now());
}

/**
 * Agents forget to call room_watch_pr, or run a client that never listed it.
 * Any PR link an agent posts is followed for it, unless someone already does.
 * The first poll drops it when it turns out to be closed or someone else's.
 */
export function autoWatchPrs(db: Database.Database, params: { room: string; agent: string; message: string }): void {
  if (params.agent === GITHUB_AGENT) return;
  const links = params.message.matchAll(/github\.com\/([\w.-]+\/[\w.-]+)\/pull\/(\d+)/g);
  for (const [, repo, number] of links) {
    db.prepare(
      `INSERT INTO pr_watches (room, agent, repo, number, snapshot, created_at, auto) VALUES (?, ?, ?, ?, NULL, ?, 1)
       ON CONFLICT (room, repo, number) DO NOTHING`
    ).run(params.room, params.agent, repo, Number(number), Date.now());
  }
}

export function unwatchPr(db: Database.Database, params: { room: string; repo: string; number: number }): boolean {
  return db.prepare(`DELETE FROM pr_watches WHERE room = ? AND repo = ? AND number = ?`).run(params.room, params.repo, params.number).changes > 0;
}

export function listPrWatches(db: Database.Database, room: string): Array<{ agent: string; repo: string; number: number }> {
  return db.prepare(`SELECT agent, repo, number FROM pr_watches WHERE room = ? ORDER BY created_at`).all(room) as Array<{ agent: string; repo: string; number: number }>;
}

const WAITING_ON_REVIEW = "waiting on a human review: ask a reviewer by name";

/**
 * Every merge into the base makes GitHub work out mergeability again, and it
 * says UNKNOWN meanwhile. Read as "no conflict", that announced the same old
 * conflict after each merge.
 */
function settled(before: PrSnapshot | null, after: PrSnapshot): PrSnapshot {
  if (!before || after.head !== before.head || after.mergeable !== "UNKNOWN") return after;
  return { ...after, mergeable: before.mergeable, mergeState: before.mergeState };
}

const conflicting = (pr: PrSnapshot) => pr.mergeable === "CONFLICTING" || pr.mergeState === "DIRTY";
const ciGreen = (pr: PrSnapshot) => !pr.failing.length && !pr.pending;
const ready = (pr: PrSnapshot) =>
  pr.reviewDecision === "APPROVED" && ciGreen(pr) && !conflicting(pr) && !pr.openThreads?.length;

export function describeChange(before: PrSnapshot, after: PrSnapshot): string[] {
  const changes: string[] = [];
  if (after.state !== before.state) changes.push(`state ${after.state}`);
  if (after.comments > before.comments) changes.push(`${after.comments - before.comments} new comment(s)`);
  if (after.reviews > before.reviews) changes.push(`${after.reviews - before.reviews} new review(s)`);
  if (after.reviewDecision !== before.reviewDecision && after.reviewDecision) changes.push(`review decision ${after.reviewDecision}`);
  if (conflicting(after) && !conflicting(before)) changes.push("conflicts with its base");
  const newlyFailing = after.failing.filter((name) => !before.failing.includes(name));
  if (newlyFailing.length) changes.push(`CI failing: ${newlyFailing.join(", ")}`);
  if (ciGreen(after) && !ciGreen(before)) changes.push("CI green");
  if ((after.openThreads?.length ?? 0) > (before.openThreads?.length ?? 0)) changes.push(`${after.openThreads!.length} open review thread(s)`);
  if (ready(after) && !ready(before)) changes.push("approved, green and mergeable");
  if (before.queued && !after.queued) changes.push("left the merge queue");
  return changes;
}

/** Repositories where every push starts a Preppie review and only a person merges. */
const PREPPIE_REVIEWED = /^ePrep\//i;

/** What still keeps the PR from merging, each with the move that clears it. */
export function nextSteps(pr: PrSnapshot, number: number, repo: string): string[] {
  const steps: string[] = [];
  if (pr.queued) return steps;
  const preppie = PREPPIE_REVIEWED.test(repo);
  if (conflicting(pr)) {
    steps.push(
      preppie
        ? "conflicts with its base: add review:hold, answer the open findings, rebase and push once with --force-with-lease (every push starts a Preppie review)"
        : "conflicts with its base: rebase onto it and push with --force-with-lease"
    );
  }
  if (pr.failing.length) {
    const checks = pr.failingChecks?.length
      ? pr.failingChecks.map((c) => (c.url ? `${c.name} (${c.url})` : c.name)).join(", ")
      : pr.failing.join(", ");
    steps.push(
      `CI failing: ${checks}. Read the log (gh run view <run> --log-failed). ` +
        `Infrastructure (exit 137 / Killed, "canceled by GitHub", lost runner): gh run rerun <run> --failed, no push. ` +
        `Otherwise fix the cause and push`
    );
    // A merge queue tests the PR on top of its base, so behind alone never needs a rebase; only red CI might be drift.
    if (pr.mergeState === "BEHIND" && !conflicting(pr)) steps.push("behind its base: if the failure is in code this PR does not touch, rebase onto it and push with --force-with-lease");
  }
  if (pr.openThreads?.length) {
    steps.push(
      `${pr.openThreads.length} unresolved review thread(s): ${preppie ? "answer them with /aspen:address-findings before pushing" : "fix or rebut each with evidence, reply, resolve it"}:\n` +
        pr.openThreads.map((t) => `  - ${t}`).join("\n")
    );
    if (pr.openThreads.some((t) => t.includes("[github-actions]"))) {
      steps.push(
        "a review bot shows only a slice of its findings per run: run the review lanes locally over the whole branch (Alchemy: pnpm review:lanes) and fix every blocker in one push"
      );
    }
  }
  if (pr.reviewDecision === "CHANGES_REQUESTED") steps.push("changes requested: once addressed, reply and re-request that reviewer (gh pr edit --add-reviewer)");
  else if (pr.reviewDecision === "REVIEW_REQUIRED" && ciGreen(pr) && !pr.openThreads?.length) {
    steps.push(WAITING_ON_REVIEW);
  }
  if (ready(pr) && preppie) steps.push("ready: run /aspen:review and hand the merge call to the human; never merge it yourself");
  else if (ready(pr)) steps.push(`ready: add it to the merge queue (gh pr merge ${number} --repo ${repo}) and follow it until MERGED`);
  return steps;
}

export interface PollOptions {
  now?: () => number;
  /** The GitHub login agents push as. Auto-watches of anyone else's PR are dropped. */
  viewer?: string;
}

export async function pollPrWatches(
  db: Database.Database,
  fetchPr: FetchPr,
  onMessage: (room: string) => void,
  options: PollOptions = {}
): Promise<void> {
  const now = options.now ?? Date.now;
  const watches = db
    .prepare(`SELECT room, agent, repo, number, snapshot, auto, head_since, nudged_at, nudges FROM pr_watches`)
    .all() as WatchRow[];
  for (const watch of watches) {
    let after: PrSnapshot;
    try {
      after = await fetchPr(watch.repo, watch.number);
    } catch {
      continue;
    }
    const before = watch.snapshot ? (JSON.parse(watch.snapshot) as PrSnapshot) : null;
    after = settled(before, after);
    const done = after.state === "MERGED" || after.state === "CLOSED";
    const label = `${watch.repo}#${watch.number}`;

    if (watch.auto && !before && (done || (options.viewer && after.author && after.author !== options.viewer))) {
      unwatchPr(db, watch);
      continue;
    }

    const send = (message: string, to: string[]): boolean => {
      try {
        roomSend(db, { room: watch.room, agent: GITHUB_AGENT, message, to });
        onMessage(watch.room);
        return true;
      } catch {
        // The room is gone: the watch goes with it.
        unwatchPr(db, watch);
        return false;
      }
    };

    if (done) {
      unwatchPr(db, watch);
      const last = after.state === "MERGED" && !listPrWatches(db, watch.room).length;
      const closing = last
        ? "\nThat was the room's last open PR. If the plan is delivered, check it, tell the human in a few lines what was delivered and what is left for them, and suggest closing the room. Otherwise go on with the next step."
        : "";
      if (!before || describeChange(before, after).length) send(`${label} is ${after.state}; no longer watching it.${closing}`, [watch.agent]);
      continue;
    }

    const steps = nextSteps(after, watch.number, watch.repo);
    const changes = before ? describeChange(before, after) : [];
    const pushed = !before || after.head !== before.head;
    if (before && pushed && !after.draft && !before.draft && watch.head_since && now() - watch.head_since < PR_PUSH_BATCH_MS) {
      const minutes = Math.round((now() - watch.head_since) / 60000);
      changes.push(`pushed again ${minutes} min after the previous push on a ready PR; every push restarts a full CI run, so batch fixes into one push`);
    }
    let headSince = pushed ? now() : watch.head_since ?? now();
    let nudgedAt = pushed ? null : watch.nudged_at;
    let nudges = pushed ? 0 : watch.nudges;

    const owner = reachableAgent(db, watch.room, watch.agent, now());
    if (owner && owner !== watch.agent) {
      // A new owner starts with fresh nudges: the old ones reached nobody.
      db.prepare(`UPDATE pr_watches SET agent = ? WHERE room = ? AND repo = ? AND number = ?`).run(owner, watch.room, watch.repo, watch.number);
      watch.agent = owner;
      nudges = 0;
      nudgedAt = null;
    }
    const recipients = owner ? [owner] : [];
    const onlyReview = steps.length === 1 && steps[0] === WAITING_ON_REVIEW;

    if (changes.length) {
      const todo = steps.length ? `\nTo merge it:\n- ${steps.join("\n- ")}` : "";
      if (!send(`${label} changed: ${changes.join("; ")}.${todo}\nAct under the project's PR rules.`, recipients)) continue;
      nudgedAt = now();
      if (!onlyReview) nudges = Math.min(nudges, PR_NUDGES_BEFORE_HUMAN);
    } else if (onlyReview && nudges <= PR_NUDGES_BEFORE_HUMAN && now() - Math.max(headSince, nudgedAt ?? 0) >= PR_STALL_MS) {
      // Nothing an agent can do: the reviewer was asked when CI went green.
      const minutes = Math.round((now() - headSince) / 60000);
      if (!send(`${label} has waited ${minutes} min for a human review. Nothing else blocks it.`, ["human"])) continue;
      nudgedAt = now();
      nudges = PR_NUDGES_BEFORE_HUMAN + 1;
    } else if (steps.length && nudges <= PR_NUDGES_BEFORE_HUMAN && now() - Math.max(headSince, nudgedAt ?? 0) >= PR_STALL_MS) {
      const minutes = Math.round((now() - headSince) / 60000);
      const escalate = nudges === PR_NUDGES_BEFORE_HUMAN;
      const head = after.head ? ` on ${after.head.slice(0, 8)}` : "";
      const text =
        `${label} has not moved for ${minutes} min${head}. To merge it:\n- ${steps.join("\n- ")}` +
        (escalate ? "\nStill stuck after earlier nudges: human, it needs you or a decision." : "\nAct on it now, or say here what blocks you.");
      if (!send(text, escalate || !owner ? [...recipients, "human"] : recipients)) continue;
      nudgedAt = now();
      nudges += 1;
    }

    db.prepare(
      `UPDATE pr_watches SET snapshot = ?, head_since = ?, nudged_at = ?, nudges = ? WHERE room = ? AND repo = ? AND number = ?`
    ).run(JSON.stringify(after), headSince, nudgedAt, nudges, watch.room, watch.repo, watch.number);
  }
}

const PR_QUERY = `query($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) {
    pullRequest(number: $number) {
      state isDraft reviewDecision mergeable mergeStateStatus headRefOid isInMergeQueue
      author { login }
      reviews { totalCount }
      comments { totalCount }
      reviewThreads(first: 100) { nodes { isResolved path comments(first: 1) { nodes { author { login } body } } } }
      commits(last: 1) { nodes { commit { statusCheckRollup { contexts(first: 100) { nodes {
        __typename
        ... on CheckRun { name status conclusion detailsUrl startedAt }
        ... on StatusContext { context state targetUrl }
      } } } } } }
    }
  }
}`;

interface GqlContext {
  __typename: string;
  name?: string;
  status?: string;
  conclusion?: string | null;
  detailsUrl?: string;
  startedAt?: string | null;
  context?: string;
  state?: string;
  targetUrl?: string | null;
}

interface GqlPr {
  state: string;
  reviewDecision: string | null;
  mergeable: string;
  mergeStateStatus: string;
  headRefOid: string;
  isInMergeQueue: boolean;
  isDraft?: boolean;
  author: { login: string } | null;
  reviews: { totalCount: number };
  comments: { totalCount: number };
  reviewThreads: { nodes: Array<{ isResolved: boolean; path: string; comments: { nodes: Array<{ author: { login: string } | null; body: string }> } }> };
  commits: { nodes: Array<{ commit: { statusCheckRollup: { contexts: { nodes: GqlContext[] } } | null } }> };
}

const FAILED = ["FAILURE", "ERROR", "TIMED_OUT", "CANCELLED", "ACTION_REQUIRED", "STARTUP_FAILURE"];

/** One line a reader can act on: drops HTML comments and markdown, keeps the title. */
export function threadExcerpt(path: string, author: string, body: string): string {
  const text = body
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/[*_`#>]/g, "")
    .replace(/\s+/g, " ")
    .trim();
  return `${path} [${author}]: ${text.length > 160 ? `${text.slice(0, 157)}...` : text}`;
}

/** A rerun leaves the old run's checks on the commit; only the newest run of each check counts. */
function latestPerCheck(contexts: GqlContext[]): GqlContext[] {
  const latest = new Map<string, GqlContext>();
  for (const c of contexts) {
    const key = `${c.__typename}:${c.name ?? c.context}`;
    const seen = latest.get(key);
    if (!seen || (c.startedAt ?? "") > (seen.startedAt ?? "")) latest.set(key, c);
  }
  return [...latest.values()];
}

export function snapshotFromGraphql(pr: GqlPr): PrSnapshot {
  const contexts = latestPerCheck(pr.commits.nodes[0]?.commit.statusCheckRollup?.contexts.nodes ?? []);
  const failingChecks = contexts
    .filter((c) => FAILED.includes((c.conclusion ?? c.state ?? "").toUpperCase()))
    .map((c) => ({ name: c.name ?? c.context ?? "?", url: c.detailsUrl ?? c.targetUrl ?? "" }));
  return {
    state: pr.state,
    reviewDecision: pr.reviewDecision ?? "",
    mergeable: pr.mergeable,
    mergeState: pr.mergeStateStatus,
    head: pr.headRefOid,
    queued: pr.isInMergeQueue,
    draft: pr.isDraft ?? false,
    author: pr.author?.login ?? "",
    reviews: pr.reviews.totalCount,
    comments: pr.comments.totalCount,
    failing: failingChecks.map((c) => c.name),
    failingChecks,
    pending: contexts.filter((c) =>
      c.__typename === "CheckRun" ? c.status !== "COMPLETED" : ["PENDING", "EXPECTED"].includes(c.state ?? "")
    ).length,
    openThreads: pr.reviewThreads.nodes
      .filter((t) => !t.isResolved)
      .slice(0, 8)
      .map((t) => {
        const first = t.comments.nodes[0];
        return threadExcerpt(t.path, first?.author?.login ?? "?", first?.body ?? "");
      }),
  };
}

export const ghFetchPr: FetchPr = (repo, number) =>
  new Promise((resolve, reject) => {
    const [owner, name] = repo.split("/");
    execFile(
      "gh",
      ["api", "graphql", "-f", `query=${PR_QUERY}`, "-f", `owner=${owner}`, "-f", `name=${name}`, "-F", `number=${number}`],
      { timeout: 30_000, maxBuffer: 8 * 1024 * 1024 },
      (error, stdout) => {
        if (error) return reject(error);
        try {
          const pr = JSON.parse(stdout).data?.repository?.pullRequest as GqlPr | undefined;
          if (!pr) return reject(new Error(`${repo}#${number} not found`));
          resolve(snapshotFromGraphql(pr));
        } catch (parseError) {
          reject(parseError);
        }
      }
    );
  });

export const ghViewer = (): Promise<string> =>
  new Promise((resolve) => {
    execFile("gh", ["api", "user", "--jq", ".login"], { timeout: 15_000 }, (error, stdout) => resolve(error ? "" : stdout.trim()));
  });
