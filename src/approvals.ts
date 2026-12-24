import type Database from "better-sqlite3";
import { roomLeads, roomMandate, roomSend } from "./store.js";

/**
 * What an agent was stopped from doing, waiting for an answer. The gate hook
 * blocks the action and files it here with a tier it worked out itself:
 * `human` for production, secrets and anything that cannot be undone, `lead`
 * for what is merely unusual. The room's lead may answer a `lead` request, and
 * a teammate the lead's own; a `human` one only the human answers, from the console. An allowed request is
 * spent by the one retry it was granted for.
 */
export type ApprovalTier = "human" | "lead";

export interface Approval {
  id: number;
  room: string;
  agent: string;
  action: string;
  reason: string | null;
  tier: ApprovalTier;
  status: "pending" | "allowed" | "denied" | "used";
  decidedBy: string | null;
  createdAt: number;
}

/** Who answers a `lead` request: another lead, or a teammate when the lead filed it. */
function reviewerFor(db: Database.Database, room: string, agent: string): string | undefined {
  const leads = roomLeads(db, room);
  const otherLead = [...leads].find((name) => name !== agent);
  if (otherLead || !leads.has(agent)) return otherLead;
  const teammate = db
    .prepare("SELECT agent FROM participants WHERE room = ? AND active = 1 AND agent NOT IN (?, 'human') ORDER BY joined_at LIMIT 1")
    .get(room, agent) as { agent: string } | undefined;
  return teammate?.agent;
}

/** `gh pr merge` and nothing else: any word it does not know leaves the command to the human. */
function parseMerge(action: string): { repo: string; number: number; admin: boolean } | null {
  if (/[^\w ./=&>-]/.test(action)) return null;
  const words = action.trim().replace(/^rtk /, "").replace(/ 2>&1$/, "").replace(/(--[\w-]+)=/g, "$1 ").split(/ +/);
  if (words.splice(0, 3).join(" ") !== "gh pr merge") return null;
  let repo = "";
  let number = 0;
  let admin = false;
  while (words.length) {
    const word = words.shift()!;
    if (/^\d+$/.test(word) && !number) number = Number(word);
    else if ((word === "--repo" || word === "-R") && !repo && /^[\w.-]+\/[\w.-]+$/.test(words[0] ?? "")) repo = words.shift()!;
    else if (word === "--match-head-commit" && /^[0-9a-f]{7,40}$/.test(words[0] ?? "")) words.shift();
    else if (word === "--admin") admin = true;
    else if (!["--squash", "--merge", "--rebase", "--auto", "--delete-branch", "-s", "-m", "-r", "-d"].includes(word)) return null;
  }
  return number && repo ? { repo, number, admin } : null;
}

/**
 * A merge the human's mandate covers: that one command alone, on a pull request
 * this room follows. Past branch protection only when the human typed /mandate
 * themselves; a yes to a plan does not say that much.
 */
function mandatedMerge(db: Database.Database, room: string, action: string): boolean {
  const mandate = roomMandate(db, room);
  const merge = mandate && parseMerge(action);
  if (!merge || (merge.admin && mandate !== "typed")) return false;
  return Boolean(
    db.prepare("SELECT 1 FROM pr_watches WHERE room = ? AND lower(repo) = lower(?) AND number = ?").get(room, merge.repo, merge.number)
  );
}

const COLUMNS = "id, room, agent, action, reason, tier, status, decided_by as decidedBy, created_at as createdAt";

export function requestApproval(
  db: Database.Database,
  params: { room: string; agent: string; action: string; reason?: string; tier?: ApprovalTier }
): { status: "allowed" | "pending" | "denied"; id: number } {
  const tier: ApprovalTier = params.tier === "lead" ? "lead" : "human";
  return db.transaction(() => {
    const previous = db
      .prepare(`SELECT ${COLUMNS} FROM approvals WHERE room = ? AND agent = ? AND action = ? AND status != 'used' ORDER BY id DESC LIMIT 1`)
      .get(params.room, params.agent, params.action) as Approval | undefined;
    // The tier comes from the gate on every retry, so an agent's approval of an
    // action the gate now calls the human's does not count, however it was filed.
    const counts = previous?.decidedBy === "human" || tier === "lead";
    if (previous?.status === "allowed" && counts) {
      db.prepare("UPDATE approvals SET status = 'used' WHERE id = ?").run(previous.id);
      return { status: "allowed" as const, id: previous.id };
    }
    if (previous?.status === "denied") return { status: "denied" as const, id: previous.id };
    if (previous?.status === "pending" && previous.tier === tier) return { status: "pending" as const, id: previous.id };
    if (previous) db.prepare("UPDATE approvals SET status = 'used' WHERE id = ?").run(previous.id);

    // The human approved the plan; what a lead could allow goes through on its own.
    if ((tier === "lead" && roomMandate(db, params.room)) || mandatedMerge(db, params.room, params.action)) {
      const id = Number(
        db.prepare("INSERT INTO approvals (room, agent, action, reason, tier, status, decided_by, created_at, decided_at) VALUES (?, ?, ?, ?, ?, 'used', 'mandate', ?, ?)")
          .run(params.room, params.agent, params.action, params.reason ?? null, tier, Date.now(), Date.now()).lastInsertRowid
      );
      return { status: "allowed" as const, id };
    }

    const id = Number(
      db.prepare("INSERT INTO approvals (room, agent, action, reason, tier, created_at) VALUES (?, ?, ?, ?, ?, ?)")
        .run(params.room, params.agent, params.action, params.reason ?? null, tier, Date.now()).lastInsertRowid
    );
    const lead = [...roomLeads(db, params.room)].find((name) => name !== params.agent);
    const reviewer = reviewerFor(db, params.room, params.agent);
    const asLead = reviewer === lead ? "as the lead" : `as the lead's reviewer (${params.agent} leads this room)`;
    const what = `${params.action}${params.reason ? ` (${params.reason})` : ""}`;
    roomSend(db, {
      room: params.room,
      agent: params.agent,
      origin: "system",
      ...(tier === "lead" && reviewer
        ? {
            to: [reviewer],
            message:
              `${params.agent} asks #${id}: ${what}. ${reviewer}, ${asLead} you may answer it with room_allow ` +
              `{room, agent: "${reviewer}", id: ${id}, allow, reason}: allow what is routine for the task, deny anything ` +
              `you would not do yourself, and leave it to the human when unsure.`,
          }
        : {
            to: lead ? ["human", lead] : ["human"],
            message:
              `${params.agent} needs your approval #${id}: ${what}. /allow ${id} or /deny ${id}` +
              (lead ? ` — ${lead}: tell the human in a line whether you would approve it.` : ""),
          }),
    });
    return { status: "pending" as const, id };
  })();
}

export function pendingApprovals(db: Database.Database, room: string): Approval[] {
  return db.prepare(`SELECT ${COLUMNS} FROM approvals WHERE room = ? AND status = 'pending' ORDER BY id`).all(room) as Approval[];
}

/**
 * An answer. The human answers anything open; the lead only `lead` requests,
 * never its own, and only while it is the lead; the lead's reviewer only the
 * lead's own `lead` requests. A denied request can still be
 * allowed later; a used one is done. Whoever filed a request takes it back by
 * denying it: it leaves the human's list, and the same command later asks anew.
 */
export function decideApproval(
  db: Database.Database,
  room: string,
  id: number,
  allow: boolean,
  by = "human",
  note?: string
): { ok: true; approval: Approval } | { ok: false; error: string } {
  const approval = db.prepare(`SELECT ${COLUMNS} FROM approvals WHERE id = ? AND room = ?`).get(id, room) as Approval | undefined;
  if (approval && approval.agent === by && !allow && ["pending", "allowed"].includes(approval.status)) {
    db.prepare("UPDATE approvals SET status = 'used', decided_by = ?, decided_at = ? WHERE id = ?").run(by, Date.now(), id);
    if (approval.status === "pending") {
      roomSend(db, { room, agent: by, origin: "system", to: ["human"], message: `${by} no longer needs #${id}${note ? `: ${note}` : ""}. It left your list.` });
    }
    return { ok: true, approval: { ...approval, status: "used", decidedBy: by } };
  }
  if (!approval || !["pending", "denied"].includes(approval.status)) return { ok: false, error: `no open request #${id} in this room` };
  if (by !== "human") {
    if (approval.agent === by) return { ok: false, error: `#${id} is your own request; the human answers it` };
    const reviewer = approval.tier === "lead" && reviewerFor(db, room, approval.agent) === by;
    if (!roomLeads(db, room).has(by) && !reviewer) return { ok: false, error: `only the human or the room's lead answers requests; ${by} is not the lead` };
    if (approval.tier === "human") return { ok: false, error: `#${id} touches production, secrets or something that cannot be undone; only the human answers it` };
  }
  db.prepare("UPDATE approvals SET status = ?, decided_by = ?, decided_at = ? WHERE id = ?").run(allow ? "allowed" : "denied", by, Date.now(), id);
  const who = by === "human" ? "" : ` by ${by}`;
  roomSend(db, {
    room,
    agent: by,
    origin: by === "human" ? "human" : "agent",
    to: [approval.agent],
    message: (allow
      ? `Approved #${id}${who}: ${approval.action}. Run it again now; it is allowed once.`
      : `Denied #${id}${who}: ${approval.action}. Do not run it; find another way or ask the human.`) + (note ? ` ${note}` : ""),
  });
  return { ok: true, approval: { ...approval, status: allow ? "allowed" : "denied", decidedBy: by } };
}
