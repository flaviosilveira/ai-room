import { randomBytes } from "node:crypto";
import fs from "node:fs";
import type Database from "better-sqlite3";
import { MAX_ATTACHMENTS_PER_MESSAGE, attachmentRoot, blobPath, displayName, storeBlob } from "./attachments.js";
import { folderSetting } from "./folders.js";
import { CONVENTION_PRESETS, LEAD_TEAM, resolveConvention, resolveTool } from "./presets.js";
import { PANE_WOKEN, harnessFor } from "./invite.js";
import { paneForAgent, workspaceName } from "./session.js";
import type {
  ActiveRoomInfo,
  WakeSpec,
  AgentBriefing,
  RoomCharter,
  Proposal,
  RosterEntry,
  ToolDeclaration,
  AgentStatus,
  AttachmentInfo,
  MessageInfo,
  ParticipantInfo,
  RoomInfo,
  RoomListInfo,
} from "./types.js";

function ensureRoom(
  db: Database.Database,
  room: string,
  createIfMissing = true,
  hint = "Use room_list with a query before joining a persistent workspace."
): { room: RoomInfo; created: boolean } {
  const now = Date.now();
  const result = db.prepare(
    `INSERT INTO rooms (name, created_at) VALUES (?, ?)
     ON CONFLICT(name) DO NOTHING`
  );
  const insert = createIfMissing ? result.run(room, now) : null;
  const row = db
    .prepare(`SELECT name, created_at as createdAt FROM rooms WHERE name = ?`)
    .get(room) as RoomInfo | undefined;
  if (!row) {
    throw new Error(`Room "${room}" does not exist. ${hint}`);
  }
  return { room: row, created: insert?.changes === 1 };
}

/**
 * Idle, and not woken since it said so. Only for a session reached through a
 * queue: a notice typed into the pane of an agent that is in fact working
 * could answer a permission prompt.
 */
function asleep(db: Database.Database, room: string, agent: string): boolean {
  return Boolean(
    db
      .prepare(`SELECT 1 FROM participants WHERE room = ? AND agent = ? AND status = 'idle' AND wake_kind = 'codex-queue' AND woken_at < status_updated_at`)
      .get(room, agent)
  );
}

function ensureParticipant(
  db: Database.Database,
  room: string,
  agent: string,
  role: string | null,
  explicitJoin = false,
  harness: string | null = null,
  /**
   * False for a plain send: a sender that never joined, or already left, stays
   * out, so one notice cannot leave it a member the stop hook holds in the room.
   */
  activates = true
): ParticipantInfo {
  const now = Date.now();
  const existing = db
    .prepare(`SELECT active FROM participants WHERE room = ? AND agent = ?`)
    .get(room, agent) as { active: number } | undefined;
  const newcomerActive = activates;

  if (existing && !existing.active && !activates) {
    db.prepare(`UPDATE participants SET last_seen_at = ? WHERE room = ? AND agent = ?`).run(now, room, agent);
  } else if (existing && !activates && asleep(db, room, agent)) {
    // A script the agent left running posts under its name when a job ends. No
    // turn is running, so it stays idle: marked as working, nothing woke it again.
    db.prepare(`UPDATE participants SET last_seen_at = ? WHERE room = ? AND agent = ?`).run(now, room, agent);
  } else if (existing) {
    // Any call from the agent means its turn is running, so it is no longer
    // idle: leaving the row idle would let the monitor show a sleeping agent
    // that is working, and let the room "resume" a session already awake. The
    // wake target stays: it is how this session is reached, not a statement
    // about what it is doing.
    db.prepare(
      `UPDATE participants
       SET last_seen_at = ?, active = 1, role = COALESCE(?, role),
           harness = COALESCE(?, harness),
           status = CASE
                      WHEN ? = 1 OR status = 'done' THEN 'working'
                      WHEN status = 'idle' THEN 'working'
                      ELSE status
                    END,
           status_detail = CASE WHEN ? = 1 OR status IN ('done', 'idle') THEN NULL ELSE status_detail END,
           status_updated_at = CASE WHEN ? = 1 OR status IN ('done', 'idle') THEN ? ELSE status_updated_at END
       WHERE room = ? AND agent = ?`
    ).run(
      now,
      role,
      harness,
      explicitJoin ? 1 : 0,
      explicitJoin ? 1 : 0,
      explicitJoin ? 1 : 0,
      now,
      room,
      agent
    );
  } else {
    db.prepare(
      `INSERT INTO participants
         (room, agent, harness, role, joined_at, last_seen_at, active, status, status_updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(room, agent, harness, role, now, now, newcomerActive ? 1 : 0, newcomerActive ? "working" : "done", now);

    // New participants start listening from "now" — they don't get flooded
    // with pre-existing history through room_listen (use room_history for that).
    const maxId = db
      .prepare(
        `SELECT COALESCE(MAX(id), 0) as maxId FROM messages WHERE room = ?`
      )
      .get(room) as { maxId: number };
    db.prepare(
      `INSERT INTO cursors (room, agent, last_message_id) VALUES (?, ?, ?)`
    ).run(room, agent, maxId.maxId);
  }

  return getParticipant(db, room, agent)!;
}

interface ParticipantRow extends Omit<ParticipantInfo, "active" | "wake"> {
  active: number;
  wakeKind: string | null;
  wakeId: string | null;
}

function toParticipant(row: ParticipantRow): ParticipantInfo {
  const { wakeKind, wakeId, ...rest } = row;
  return {
    ...rest,
    active: !!row.active,
    wake: wakeKind && wakeId ? { kind: wakeKind as WakeSpec["kind"], id: wakeId } : null,
  };
}

const PARTICIPANT_COLUMNS = `room, agent, harness, role, joined_at as joinedAt,
        last_seen_at as lastSeenAt, active, status, status_detail as statusDetail,
        status_updated_at as statusUpdatedAt, wake_kind as wakeKind, wake_id as wakeId,
        wake_error as wakeError`;

function getParticipant(
  db: Database.Database,
  room: string,
  agent: string
): ParticipantInfo | null {
  const row = db
    .prepare(`SELECT ${PARTICIPANT_COLUMNS} FROM participants WHERE room = ? AND agent = ?`)
    .get(room, agent) as ParticipantRow | undefined;
  return row ? toParticipant(row) : null;
}

export function roomJoin(
  db: Database.Database,
  params: {
    room: string;
    agent: string;
    role?: string;
    harness?: string;
    createIfMissing?: boolean;
    /** How this very session is resumed; replaces the one of an earlier process. */
    wake?: WakeSpec;
  }
): {
  room: RoomInfo;
  participant: ParticipantInfo;
  created: boolean;
  briefing: Partial<AgentBriefing> | null;
  summary?: RoomSummary;
  nextAction: string;
} {
  const result = ensureRoom(db, params.room, params.createIfMissing ?? true);

  // The charter's roster stays the single source of truth for roles; the
  // participant row only mirrors it, so `room_who` can show who is playing what
  // without a second lookup. An explicit role argument still wins.
  const rosterEntry = roomCharter(db, params.room)?.roster.find(
    (entry) => entry.agent === params.agent
  );

  // Rejoining is usually a fresh process with no memory of the room, so a room
  // that already did work has to say so, or the agent starts over from the brief.
  const history = roomMessageCount(db, params.room);

  ensureParticipant(
    db,
    params.room,
    params.agent,
    params.role ?? rosterEntry?.role ?? null,
    true,
    params.harness ?? rosterEntry?.harness ?? null
  );
  // Wakes spent on the process before this one say nothing about this one.
  db.prepare(`UPDATE participants SET wake_attempts = 0 WHERE room = ? AND agent = ?`).run(params.room, params.agent);
  if (params.wake) setWakeTarget(db, { room: params.room, agent: params.agent, wake: params.wake });
  const participant = getParticipant(db, params.room, params.agent)!;
  const briefing = roomBriefing(db, params.room, params.agent);
  const summary = roomSummary(db, params.room);
  const catchUp = !history
    ? ""
    : summary
      ? ` This room already has ${history} message(s). \`summary\` is where it stands, as of message #${summary.throughMessageId}: read it, then only what came after with room_history({ after: ${summary.throughMessageId} }), and continue from there instead of starting the brief over.`
      : ` This room already has ${history} message(s). Unless you remember them, read the last ${REJOIN_HISTORY} with room_history({ limit: ${REJOIN_HISTORY} }) and continue from there instead of starting the brief over.`;
  const firstSummary =
    history && !summary && roomLeads(db, params.room).has(params.agent)
      ? " As the lead, once caught up, write the room's first summary with room_summary so the next one to join reads that instead."
      : "";
  const lookBack = history
    ? " Do not page back through older history; find something specific with room_history({ query })."
    : "";
  return {
    room: result.room,
    participant,
    created: result.created,
    briefing: briefing && joinBriefing(briefing, roomLeads(db, params.room).has(params.agent)),
    ...(summary ? { summary } : {}),
    // Joining is not the job. Without this an agent reads a perfectly good
    // briefing and parks in room_wait, and the room stays silent until a human
    // tells it to start — which is exactly what the charter exists to avoid.
    nextAction:
      (briefing
        ? "Start now: do the work your role in the briefing calls for, and publish what you are doing with room_send. Call room_wait only once you are blocked or waiting on a teammate."
        : "No charter is set for this room. Ask in room_send what the room is for, then call room_wait.") + catchUp + firstSummary + lookBack,
  };
}

/**
 * What room_join sends: the roster already comes split into you and teammates,
 * empty fields add nothing, and a teammate gets only the part of the lead's
 * rules that concerns it.
 */
function joinBriefing(briefing: AgentBriefing, isLead: boolean): Partial<AgentBriefing> {
  const { room: _room, roster: _roster, createdAt: _created, updatedAt: _updated, conventionPreset: _preset, ...rest } = briefing;
  const conventions =
    !isLead && rest.conventions ? rest.conventions.replace(CONVENTION_PRESETS.lead, LEAD_TEAM) : rest.conventions;
  return Object.fromEntries(
    Object.entries({ ...rest, conventions }).filter(
      ([, value]) => value !== null && value !== false && !(Array.isArray(value) && !value.length)
    )
  ) as Partial<AgentBriefing>;
}

/** How many recent messages an agent rejoining a room without a summary reads. */
const REJOIN_HISTORY = 20;

export interface RoomSummary {
  text: string;
  /** The last message the summary accounts for; what came after is still to read. */
  throughMessageId: number;
  updatedBy: string | null;
  updatedAt: number;
}

export function roomSummary(db: Database.Database, room: string): RoomSummary | null {
  return (
    (db
      .prepare(
        `SELECT summary as text, through_message_id as throughMessageId, updated_by as updatedBy, updated_at as updatedAt
         FROM room_summaries WHERE room = ?`
      )
      .get(room) as RoomSummary | undefined) ?? null
  );
}

/**
 * Where the room stands, kept by its lead, so whoever joins again reads a page
 * instead of rebuilding the task from hundreds of messages. A room without a
 * lead lets any of its agents keep it.
 */
export function roomSetSummary(db: Database.Database, params: { room: string; agent: string; summary: string }): RoomSummary {
  ensureRoom(db, params.room, false, "Call room_join first.");
  const leads = roomLeads(db, params.room);
  if (params.agent !== "human" && leads.size && !leads.has(params.agent)) {
    throw new Error("only the lead keeps the room's summary; send what it should add to the lead");
  }
  const text = params.summary.trim();
  if (!text) throw new Error("the summary is empty");
  const through = (db.prepare("SELECT COALESCE(MAX(id), 0) as id FROM messages WHERE room = ?").get(params.room) as { id: number }).id;
  db.prepare(
    `INSERT INTO room_summaries (room, summary, through_message_id, updated_by, updated_at) VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(room) DO UPDATE SET summary = excluded.summary, through_message_id = excluded.through_message_id,
       updated_by = excluded.updated_by, updated_at = excluded.updated_at`
  ).run(params.room, text, through, params.agent, Date.now());
  return roomSummary(db, params.room)!;
}

export function roomSend(
  db: Database.Database,
  params: {
    room: string;
    agent: string;
    message: string;
    /**
     * Server-controlled. Only the human console writes "human"; agents can never
     * claim it, which is what keeps `origin` trustworthy as an authority signal.
     */
    origin?: MessageInfo["origin"];
    /** Uploaded to this room beforehand; they become part of this one message. */
    attachmentIds?: string[];
    to?: string[];
    ifNoAnswer?: IfNoAnswer;
  }
): MessageInfo {
  const to = [...new Set((params.to ?? []).map((name) => name.trim()).filter(Boolean))];
  const origin = params.origin ?? "agent";
  const attachmentIds = [...new Set(params.attachmentIds ?? [])];
  if (attachmentIds.length > MAX_ATTACHMENTS_PER_MESSAGE) {
    throw new Error(`at most ${MAX_ATTACHMENTS_PER_MESSAGE} attachments per message`);
  }
  ensureRoom(db, params.room, false, "Call room_join first; room_send never creates a room, so a typo cannot silently fork the conversation.");
  ensureParticipant(db, params.room, params.agent, null, false, null, false);

  const plan = origin === "human" && params.agent === "human" ? approvedPlan(db, params.room, params.message) : null;
  const question = origin === "agent" && asksHuman(params.message, params.ifNoAnswer);
  const ifNoAnswer = question ? (params.ifNoAnswer ?? impliedAnswer(params.message)) : null;
  const newPlan = ifNoAnswer === "plan";

  const now = Date.now();
  // One message and its attachments land together or not at all: a reader
  // must never see the text without the image it refers to.
  const info = db.transaction(() => {
    for (const id of attachmentIds) {
      const found = db
        .prepare(`SELECT 1 FROM attachments WHERE id = ? AND room = ? AND purged_at IS NULL`)
        .get(id, params.room);
      if (!found) throw new Error(`attachment "${id}" does not exist in room "${params.room}"`);
    }
    const inserted = db
      .prepare(
        `INSERT INTO messages (room, agent, origin, content, created_at, recipients, if_no_answer)
         VALUES (?, ?, ?, ?, ?, ?, ?)`
      )
      .run(params.room, params.agent, origin, params.message, now, to.length ? JSON.stringify(to) : null, ifNoAnswer);
    attachmentIds.forEach((id, position) => {
      db.prepare(
        `INSERT INTO message_attachments (message_id, attachment_id, position) VALUES (?, ?, ?)`
      ).run(inserted.lastInsertRowid, id, position);
    });
    return inserted;
  })();

  db.prepare(`UPDATE participants SET last_seen_at = ? WHERE room = ? AND agent = ?`).run(
    now,
    params.room,
    params.agent
  );

  if (newPlan) {
    // The yes was to the plan before this one.
    db.prepare(`UPDATE room_profiles SET mandate = 0 WHERE room = ?`).run(params.room);
  } else if (plan) {
    if (!roomMandate(db, params.room)) setRoomMandate(db, params.room, "plan");
    roomSend(db, {
      room: params.room,
      agent: "ai-room",
      message: `[MANDATE ON] The human approved plan #${plan.n}: carry it to the end without asking, merging this room's own pull requests included where the repository's rules let you: ${MERGE_FORM}. Other production changes, secrets and pushes to main still wait for them; for anything else decide, note it as [DECISION], and keep going. (/mandate off takes it back.)${standing(db, params.room)}`,
    });
  }

  return {
    id: Number(info.lastInsertRowid),
    room: params.room,
    agent: params.agent,
    origin,
    content: params.message,
    createdAt: now,
    ...(to.length ? { to } : {}),
    ...(attachmentIds.length ? { attachments: attachmentIds.map((id) => getAttachment(db, params.room, id)!) } : {}),
  };
}

export function roomListen(
  db: Database.Database,
  params: { room: string; agent: string }
): MessageInfo[] {
  ensureRoom(db, params.room, false, "Call room_join first; room_listen never creates a room.");
  ensureParticipant(db, params.room, params.agent, null);

  const listen = db.transaction((room: string, agent: string) => {
    const cursor = db
      .prepare(
        `SELECT last_message_id as lastMessageId FROM cursors WHERE room = ? AND agent = ?`
      )
      .get(room, agent) as { lastMessageId: number };

    const rows = db
      .prepare(
        `SELECT id, room, agent, origin, content, created_at as createdAt, recipients
         FROM messages
         WHERE room = ? AND id > ? AND agent != ?
         ORDER BY id ASC`
      )
      .all(room, cursor.lastMessageId, agent) as MessageInfo[];

    // Advance the cursor past every message up to "now" (not just the ones
    // returned), so a re-send by this same agent never later appears as new.
    const maxId = db
      .prepare(`SELECT COALESCE(MAX(id), ?) as maxId FROM messages WHERE room = ?`)
      .get(cursor.lastMessageId, room) as { maxId: number };

    if (maxId.maxId > cursor.lastMessageId) {
      db.prepare(
        `UPDATE cursors SET last_message_id = ? WHERE room = ? AND agent = ?`
      ).run(maxId.maxId, room, agent);
    }

    db.prepare(
      `UPDATE participants SET last_seen_at = ? WHERE room = ? AND agent = ?`
    ).run(Date.now(), room, agent);

    return withAttachments(db, rows);
  });

  return listen(params.room, params.agent);
}

/**
 * Marks everything up to `upToId` as seen by `agent`, without returning it.
 *
 * The console reads the room over the live feed, never through room_listen, so
 * the human's cursor never moved and the monitor showed a human with dozens of
 * "unread" messages it had been watching scroll by all along.
 */
/**
 * The unread messages of an idle agent, when they are all the human's own
 * words and short enough to hand over in the wake itself. Anything an agent
 * wrote, or a message with attachments, still goes through room_listen.
 */
export function humanOnlyUnread(
  db: Database.Database,
  room: string,
  agent: string,
  after: number,
  maxChars = 1500
): { upToId: number; texts: string[] } | null {
  const rows = db
    .prepare(
      `SELECT m.id, m.origin, m.agent, m.content,
              EXISTS (SELECT 1 FROM message_attachments a WHERE a.message_id = m.id) AS attached
       FROM messages m WHERE m.room = ? AND m.id > ? AND m.agent != ? ORDER BY m.id`
    )
    .all(room, after, agent) as { id: number; origin: string; agent: string; content: string; attached: number }[];
  if (!rows.length || rows.some((row) => row.origin !== "human" || row.agent !== "human" || row.attached)) return null;
  const texts = rows.map((row) => row.content);
  if (texts.join("\n").length > maxChars) return null;
  return { upToId: rows[rows.length - 1].id, texts };
}

/** Moves an agent's read position forward after its messages reached it in a wake. */
export function advanceCursor(db: Database.Database, room: string, agent: string, upToId: number): void {
  db.prepare("UPDATE cursors SET last_message_id = MAX(last_message_id, ?) WHERE room = ? AND agent = ?").run(upToId, room, agent);
}

export function markRead(
  db: Database.Database,
  params: { room: string; agent: string; upToId: number }
): void {
  // Only for a viewer that reads by watching. An agent's cursor is what decides
  // whether it gets resumed, so a feed opened under its name must not advance
  // it — that would be the room deciding the agent had read something.
  const participant = getParticipant(db, params.room, params.agent);
  if (participant?.wake || participant?.status === "idle") return;

  const row = db
    .prepare(`SELECT last_message_id as lastMessageId FROM cursors WHERE room = ? AND agent = ?`)
    .get(params.room, params.agent) as { lastMessageId: number } | undefined;
  if (row === undefined) {
    // No cursor row means this viewer never joined; nothing to track for it.
    if (!participant) return;
    db.prepare(`INSERT INTO cursors (room, agent, last_message_id) VALUES (?, ?, ?)`).run(
      params.room,
      params.agent,
      params.upToId
    );
    return;
  }
  if (params.upToId > row.lastMessageId) {
    db.prepare(`UPDATE cursors SET last_message_id = ? WHERE room = ? AND agent = ?`).run(
      params.upToId,
      params.room,
      params.agent
    );
  }
}

export function roomHistory(
  db: Database.Database,
  params: {
    room: string;
    limit?: number;
    after?: number;
    before?: number;
    agent?: string;
  }
): MessageInfo[] {
  const clauses = ["room = ?"];
  const args: unknown[] = [params.room];

  if (params.after !== undefined) {
    clauses.push("id > ?");
    args.push(params.after);
  }
  if (params.before !== undefined) {
    clauses.push("id < ?");
    args.push(params.before);
  }
  if (params.agent !== undefined) {
    clauses.push("agent = ?");
    args.push(params.agent);
  }

  const limit = params.limit ?? 50;
  args.push(limit);

  // Paging forward from `after` takes the OLDEST matches past that id; every
  // other call takes the NEWEST matches. Selecting the oldest N by default made
  // `room_history(limit: 50)` on a busy room return message 1..50 — the start of
  // the conversation — rather than what was just said.
  const pageForward = params.after !== undefined && params.before === undefined;

  const rows = db
    .prepare(
      `SELECT id, room, agent, origin, content, createdAt, recipients FROM (
         SELECT id, room, agent, origin, content, created_at as createdAt, recipients
         FROM messages
         WHERE ${clauses.join(" AND ")}
         ORDER BY id ${pageForward ? "ASC" : "DESC"}
         LIMIT ?
       )
       ORDER BY id ASC`
    )
    .all(...args) as MessageInfo[];

  return withAttachments(db, rows);
}

/**
 * Messages across every room (or one) whose content contains `text`, oldest
 * first. The match is literal and case-insensitive: instr() over lower(), not
 * LIKE, so "%" and "_" are ordinary characters. lower() folds ASCII letters only.
 */
export function searchMessages(
  db: Database.Database,
  params: { text: string; room?: string; agent?: string; limit?: number }
): { messages: MessageInfo[]; total: number } {
  const clauses = ["instr(lower(content), lower(?)) > 0"];
  const args: unknown[] = [params.text];
  if (params.room !== undefined) {
    clauses.push("room = ?");
    args.push(params.room);
  }
  if (params.agent !== undefined) {
    clauses.push("agent = ?");
    args.push(params.agent);
  }
  const where = clauses.join(" AND ");
  const total = (db.prepare(`SELECT COUNT(*) AS n FROM messages WHERE ${where}`).get(...args) as { n: number }).n;
  const rows = db
    .prepare(
      `SELECT id, room, agent, origin, content, created_at as createdAt, recipients
       FROM messages WHERE ${where} ORDER BY id ASC LIMIT ?`
    )
    .all(...args, params.limit ?? -1) as MessageInfo[];
  return { messages: withAttachments(db, rows), total };
}

/* ----------------------------------------------------------- attachments */

interface AttachmentRow {
  id: string;
  sha256: string;
  ext: string;
  name: string;
  mime: string;
  bytes: number;
  width: number | null;
  height: number | null;
  createdAt: number;
  purgedAt: number | null;
}

const ATTACHMENT_COLUMNS = `a.id, a.sha256, a.ext, a.name, a.mime, a.bytes, a.width, a.height,
       a.created_at as createdAt, a.purged_at as purgedAt`;

function toAttachment(row: AttachmentRow): AttachmentInfo {
  return {
    id: row.id,
    name: row.name,
    mime: row.mime,
    bytes: row.bytes,
    width: row.width,
    height: row.height,
    path: row.purgedAt ? null : blobPath(row.sha256, row.ext),
    createdAt: row.createdAt,
  };
}

function withAttachments(db: Database.Database, stored: (MessageInfo & { recipients?: string | null })[]): MessageInfo[] {
  const messages: MessageInfo[] = stored.map(({ recipients, ...message }) => (recipients ? { ...message, to: JSON.parse(recipients) } : message));
  if (!messages.length) return messages;
  const ids = messages.map((m) => m.id);
  const rows = db
    .prepare(
      `SELECT ma.message_id as messageId, ${ATTACHMENT_COLUMNS}
       FROM message_attachments ma JOIN attachments a ON a.id = ma.attachment_id
       WHERE ma.message_id IN (${ids.map(() => "?").join(",")})
       ORDER BY ma.message_id, ma.position`
    )
    .all(...ids) as (AttachmentRow & { messageId: number })[];
  if (!rows.length) return messages;
  const byMessage = new Map<number, AttachmentInfo[]>();
  for (const row of rows) {
    const list = byMessage.get(row.messageId) ?? [];
    list.push(toAttachment(row));
    byMessage.set(row.messageId, list);
  }
  return messages.map((m) => (byMessage.has(m.id) ? { ...m, attachments: byMessage.get(m.id) } : m));
}

/** Stores the bytes and registers them in the room, not yet part of any message. */
export function createAttachment(
  db: Database.Database,
  params: { room: string; bytes: Buffer; name?: string }
): AttachmentInfo {
  ensureRoom(db, params.room, false);
  const blob = storeBlob(params.bytes, params.name, attachmentRoot());
  const id = `att_${randomBytes(8).toString("hex")}`;
  const now = Date.now();
  db.prepare(
    `INSERT INTO attachments (id, room, sha256, mime, ext, bytes, width, height, name, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    id,
    params.room,
    blob.sha256,
    blob.mime,
    blob.ext,
    blob.bytes,
    blob.width,
    blob.height,
    displayName(params.name, `${blob.kind}.${blob.ext}`),
    now
  );
  return getAttachment(db, params.room, id)!;
}

/** Scoped to the room: an id from another room reads as nonexistent. */
export function getAttachment(db: Database.Database, room: string, id: string): AttachmentInfo | null {
  const row = db
    .prepare(`SELECT ${ATTACHMENT_COLUMNS} FROM attachments a WHERE a.id = ? AND a.room = ?`)
    .get(id, room) as AttachmentRow | undefined;
  return row ? toAttachment(row) : null;
}

function deleteUnreferencedBlob(db: Database.Database, sha256: string, ext: string): void {
  const alive = db
    .prepare(`SELECT 1 FROM attachments WHERE sha256 = ? AND purged_at IS NULL`)
    .get(sha256);
  if (!alive) fs.rmSync(blobPath(sha256, ext), { force: true });
}

/**
 * Uploads the console staged and never sent. They belong to no message, so
 * nothing will ever point at them.
 */
export function collectOrphanAttachments(db: Database.Database, olderThanMs = 60 * 60 * 1000): number {
  const cutoff = Date.now() - olderThanMs;
  const orphans = db
    .prepare(
      `SELECT id, sha256, ext FROM attachments a
       WHERE created_at < ? AND NOT EXISTS (SELECT 1 FROM message_attachments ma WHERE ma.attachment_id = a.id)`
    )
    .all(cutoff) as { id: string; sha256: string; ext: string }[];
  for (const orphan of orphans) {
    db.prepare(`DELETE FROM attachments WHERE id = ?`).run(orphan.id);
    deleteUnreferencedBlob(db, orphan.sha256, orphan.ext);
  }
  return orphans.length;
}

/**
 * Frees the files of old attachments while the messages keep their metadata,
 * so history still says what was sent and the tool answers "purged" instead
 * of pointing at a file that is gone.
 */
export function pruneAttachments(
  db: Database.Database,
  params: { olderThanMs: number; room?: string }
): number {
  const cutoff = Date.now() - params.olderThanMs;
  const rows = db
    .prepare(
      `SELECT id, sha256, ext FROM attachments
       WHERE purged_at IS NULL AND created_at < ? ${params.room ? "AND room = ?" : ""}`
    )
    .all(...(params.room ? [cutoff, params.room] : [cutoff])) as { id: string; sha256: string; ext: string }[];
  const now = Date.now();
  for (const row of rows) {
    db.prepare(`UPDATE attachments SET purged_at = ? WHERE id = ?`).run(now, row.id);
    deleteUnreferencedBlob(db, row.sha256, row.ext);
  }
  return rows.length;
}

/**
 * Removes a room and everything it owns: history, charter, participants,
 * cursors and attachments, including files no other room shares. Irreversible,
 * so it is a human command only and never an MCP tool.
 */
export function roomDelete(db: Database.Database, room: string): { messages: number; attachments: number } | null {
  if (!roomExists(db, room)) return null;
  const blobs = db
    .prepare(`SELECT DISTINCT sha256, ext FROM attachments WHERE room = ?`)
    .all(room) as { sha256: string; ext: string }[];
  const counts = db.transaction(() => {
    const messages = roomMessageCount(db, room);
    const attachments = (db.prepare(`SELECT COUNT(*) as n FROM attachments WHERE room = ?`).get(room) as { n: number }).n;
    db.prepare(
      `DELETE FROM message_attachments WHERE message_id IN (SELECT id FROM messages WHERE room = ?)
          OR attachment_id IN (SELECT id FROM attachments WHERE room = ?)`
    ).run(room, room);
    for (const table of ["attachments", "messages", "cursors", "participants", "room_profiles", "room_summaries", "approvals"]) {
      db.prepare(`DELETE FROM ${table} WHERE room = ?`).run(room);
    }
    db.prepare(`DELETE FROM rooms WHERE name = ?`).run(room);
    return { messages, attachments };
  })();
  for (const blob of blobs) deleteUnreferencedBlob(db, blob.sha256, blob.ext);
  return counts;
}

export interface StorageCounts {
  rooms: number;
  messages: number;
  attachments: number;
  purgedAttachments: number;
  attachmentBytes: number;
  largestRooms: { room: string; messages: number; attachments: number; attachmentBytes: number; lastActivityAt: number | null }[];
}

export function storageCounts(db: Database.Database, top = 10): StorageCounts {
  const one = (sql: string) => (db.prepare(sql).get() as { n: number | null }).n ?? 0;
  return {
    rooms: one(`SELECT COUNT(*) as n FROM rooms`),
    messages: one(`SELECT COUNT(*) as n FROM messages`),
    attachments: one(`SELECT COUNT(*) as n FROM attachments WHERE purged_at IS NULL`),
    purgedAttachments: one(`SELECT COUNT(*) as n FROM attachments WHERE purged_at IS NOT NULL`),
    // Counted once per stored file: identical uploads share one.
    attachmentBytes: one(`SELECT SUM(bytes) as n FROM (SELECT DISTINCT sha256, bytes FROM attachments WHERE purged_at IS NULL)`),
    largestRooms: db
      .prepare(
        `SELECT r.name as room,
                (SELECT COUNT(*) FROM messages m WHERE m.room = r.name) as messages,
                (SELECT COUNT(*) FROM attachments a WHERE a.room = r.name AND a.purged_at IS NULL) as attachments,
                COALESCE((SELECT SUM(bytes) FROM attachments a WHERE a.room = r.name AND a.purged_at IS NULL), 0) as attachmentBytes,
                (SELECT MAX(created_at) FROM messages m WHERE m.room = r.name) as lastActivityAt
         FROM rooms r
         ORDER BY attachmentBytes DESC, messages DESC
         LIMIT ?`
      )
      .all(top) as StorageCounts["largestRooms"],
  };
}

/**
 * SQLite keeps the pages freed by delete and prune for reuse instead of
 * shrinking the file. This folds the write-ahead log back into the database
 * and rewrites it without the free pages.
 */
export function compactDatabase(db: Database.Database): void {
  db.pragma("wal_checkpoint(TRUNCATE)");
  db.exec("VACUUM");
  db.pragma("wal_checkpoint(TRUNCATE)");
}

export function participantHarness(db: Database.Database, room: string, agent: string): string | null {
  const participant = getParticipant(db, room, agent);
  if (!participant) return null;
  return participant.harness ?? harnessFor(participant.agent);
}

/**
 * `unread` is counted here rather than reported by the agent: cursors are the
 * server's own record, so it is the one delivery fact nobody can misstate.
 * Wait liveness lives in the wait registry, so callers that have it decorate
 * these rows with `waitActive`.
 */
/**
 * An agent goes idle by ending its turn, which means it can no longer notice
 * anything by itself. It registers how it can be resumed first; without that
 * target there is nothing to wake and idle would be indistinguishable from gone.
 */
/** Only for an agent that really has a pane: an agent outside the workspace would sleep behind a route to nowhere. */
/** The workspace a pane-hosted harness is reached through, or null for the others. */
export function paneWakeId(harness: string, room: string): string | null {
  return PANE_WOKEN.has(harness) ? workspaceName(room) : null;
}

function paneWake(room: string, participant: ParticipantInfo): WakeSpec | null {
  const session = paneWakeId(participant.harness ?? harnessFor(participant.agent), room);
  return session && paneForAgent(session, participant.agent) ? { kind: "tmux-pane", id: session } : null;
}

export function roomIdle(
  db: Database.Database,
  params: { room: string; agent: string; wake?: WakeSpec; detail?: string | null }
): ParticipantInfo {
  ensureRoom(db, params.room, false);
  const existing = getParticipant(db, params.room, params.agent);
  if (!existing) {
    throw new Error(`Agent "${params.agent}" has not joined room "${params.room}".`);
  }
  // A pane-hosted harness is reached through the workspace pane tagged with
  // its name, and that workspace's name follows from the room alone. Waiting
  // for the launcher to register it held `open` until every agent had joined.
  // Without any way back, going idle would be going away.
  const wake = params.wake ?? existing.wake ?? paneWake(params.room, existing);
  if (!wake) {
    throw new Error(
      `No way to resume "${params.agent}" in "${params.room}": pass a wake target, ` +
        `or stay working — going idle without one would make you unreachable.`
    );
  }
  const now = Date.now();
  // The mark is what this agent has actually read, not what exists: a message
  // that landed between its last drain and this call was never seen, and using
  // MAX(id) here would bury it until somebody else happened to speak.
  const latest = db
    .prepare(`SELECT COALESCE(last_message_id, 0) as id FROM cursors WHERE room = ? AND agent = ?`)
    .get(params.room, params.agent) as { id: number } | undefined;
  db.prepare(
    `UPDATE participants
     SET status = 'idle', status_detail = ?, status_updated_at = ?, last_seen_at = ?,
         active = 1, wake_kind = ?, wake_id = ?, wake_error = NULL, idle_mark = ?
     WHERE room = ? AND agent = ?`
  ).run(
    params.detail ?? null,
    now,
    now,
    wake.kind,
    wake.id,
    latest?.id ?? 0,
    params.room,
    params.agent
  );
  return getParticipant(db, params.room, params.agent)!;
}

/**
 * Records how a session can be reached, without touching what it is doing. The
 * launcher calls this for a pane it just created, so an agent is reachable from
 * the moment it exists rather than only after it declares itself idle.
 */
export function setWakeTarget(
  db: Database.Database,
  params: { room: string; agent: string; wake: WakeSpec }
): void {
  db.prepare(
    `UPDATE participants SET wake_kind = ?, wake_id = ?, wake_error = NULL
     WHERE room = ? AND agent = ?`
  ).run(params.wake.kind, params.wake.id, params.room, params.agent);
}

export interface WakeTarget {
  agent: string;
  wakeKind: WakeSpec["kind"];
  wakeId: string;
  unread: number;
  /** The agent's read position when this target was selected. */
  cursor: number;
  /** The newest unread message that calls it. */
  newest: number;
}

/**
 * Whether a message calls this agent back. Everyone still reads every message
 * once awake; this only decides who is woken for it. A message with recipients
 * is for them, the human's own words go to the lead who answers them, and
 * anything else is for the whole room. Waking all on every aside is what spent
 * the tokens: the lead delegating to claude-2 woke codex to read it and say ok.
 */
export function callsAgent(
  message: { agent: string; origin: string; recipients: string | null },
  agent: string,
  leads: Set<string>
): boolean {
  if (message.agent === agent) return false;
  const to = message.recipients ? (JSON.parse(message.recipients) as string[]) : [];
  if (to.length) return to.includes(agent);
  if (message.origin === "human" && leads.size) return leads.has(agent);
  return true;
}

const EVERYONE = new Set(["all", "everyone", "todos"]);

/**
 * The human's `@codex @agy …` at the start of a line names who it is for;
 * `@all` is every agent. Only names in the room count, so an email address
 * or a stray @ stays text.
 */
export function mentionedAgents(db: Database.Database, room: string, message: string): string[] | undefined {
  const agents = (db.prepare("SELECT agent FROM participants WHERE room = ? AND active = 1 AND agent != 'human'").all(room) as { agent: string }[])
    .map((row) => row.agent);
  const opening = /^\s*((?:@[\w.-]+[,:]?\s*)+)/.exec(message)?.[1] ?? "";
  const names = [...opening.matchAll(/@([\w.-]+)/g)].map((match) => match[1].toLowerCase());
  if (names.some((name) => EVERYONE.has(name))) return agents;
  const to = [...new Set(names.filter((name) => agents.includes(name)))];
  return to.length ? to : undefined;
}

export function roomLeads(db: Database.Database, room: string): Set<string> {
  const rows = db.prepare("SELECT agent, role FROM participants WHERE room = ? AND active = 1").all(room) as { agent: string; role: string | null }[];
  return new Set(rows.filter((row) => row.role?.split(/,\s*/).includes("lead")).map((row) => row.agent));
}

/**
 * An agent that says it is working and has not called in this long probably
 * ended its turn without room_idle. Codex queues a notice that lands mid-turn,
 * so being wrong costs one late read; a pane would take it as typed, over
 * whatever prompt is open, so those are left alone.
 */
export const SILENT_WORKER_MS = 5 * 60_000;
/** Busy agents read within minutes and stuck ones are brought back by then; past this, the human has to look. */
const UNREAD_LATE_MS = 15 * 60_000;

/** What this agent has not read, and which of it calls it. */
export function unreadCalls(
  db: Database.Database,
  room: string,
  agent: string
): { cursor: number; unread: number; messages: { id: number; origin: string; recipients: string | null; createdAt: number }[] } {
  const row = db.prepare("SELECT last_message_id as id FROM cursors WHERE room = ? AND agent = ?").get(room, agent) as { id: number } | undefined;
  const cursor = row?.id ?? 0;
  const unread = db
    .prepare("SELECT id, agent, origin, recipients, created_at as createdAt FROM messages WHERE room = ? AND id > ? AND agent != ? ORDER BY id")
    .all(room, cursor, agent) as { id: number; agent: string; origin: string; recipients: string | null; createdAt: number }[];
  const leads = roomLeads(db, room);
  return { cursor, unread: unread.length, messages: unread.filter((message) => callsAgent(message, agent, leads)) };
}

/** Agents in this room that are asleep and have something to come back for. */
export function idleParticipantsWithUnread(
  db: Database.Database,
  room: string,
  now = Date.now()
): WakeTarget[] {
  const leads = roomLeads(db, room);
  const since = db.prepare("SELECT id, agent, origin, recipients FROM messages WHERE room = ? AND id > ? ORDER BY id DESC");
  return (db
    .prepare(
      `SELECT p.agent, p.wake_kind as wakeKind, p.wake_id as wakeId, p.idle_mark as idleMark,
              p.status, p.wake_cursor as wakeCursor, p.wake_attempts as attempts, p.wake_message as wakeMessage,
              COALESCE((SELECT c.last_message_id FROM cursors c
                         WHERE c.room = p.room AND c.agent = p.agent), 0) as cursor,
              (SELECT COUNT(*) FROM messages m
                WHERE m.room = p.room AND m.agent != p.agent
                  AND m.id > COALESCE((SELECT c.last_message_id FROM cursors c
                                        WHERE c.room = p.room AND c.agent = p.agent), 0)
              ) as unread
       FROM participants p
       WHERE p.room = ? AND p.active = 1
         AND (p.status = 'idle' OR (p.status = 'working' AND p.wake_kind = 'codex-queue' AND p.last_seen_at < ?))
         AND p.wake_kind IS NOT NULL AND p.wake_id IS NOT NULL`
    )
    .all(room, now - SILENT_WORKER_MS) as (Omit<WakeTarget, "newest"> & {
      idleMark: number;
      status: string;
      wakeCursor: number;
      attempts: number;
      wakeMessage: number;
    })[])
    .flatMap(({ idleMark, status, wakeCursor, attempts, wakeMessage, ...target }) => {
      // Something for it that it has not read, and that arrived after it fell asleep.
      const unread = since.all(room, Math.max(idleMark, target.cursor)) as { id: number; agent: string; origin: string; recipients: string | null }[];
      const newest = unread.find(
        // One that may still be working is only interrupted by name.
        (message) => callsAgent(message, target.agent, leads) && (status === "idle" || message.recipients)
      )?.id;
      if (newest === undefined) return [];
      const ignored = wakeCursor === target.cursor && attempts >= WAKE_ATTEMPT_LIMIT && newest <= wakeMessage;
      return ignored ? [] : [{ ...target, newest }];
    });
}

/**
 * Counts one resume against the agent's current read position. The counter
 * resets as soon as it reads something or something new calls it, so only
 * repeating the same notice is throttled.
 */
export function recordWakeAttempt(
  db: Database.Database,
  room: string,
  agent: string,
  cursor: number,
  newest: number
): void {
  db.prepare(
    `UPDATE participants
     SET wake_attempts = CASE WHEN wake_cursor = ? AND wake_message >= ? THEN wake_attempts + 1 ELSE 1 END,
         wake_cursor = ?, wake_message = ?, woken_at = ?
     WHERE room = ? AND agent = ?`
  ).run(cursor, newest, cursor, newest, Date.now(), room, agent);
}

/** When an agent's plan is back, or 0 while it has quota. */
export function outOfQuota(db: Database.Database, room: string, agent: string, now = Date.now()): number {
  const row = db.prepare(`SELECT quota_until as until FROM participants WHERE room = ? AND agent = ?`).get(room, agent) as { until: number } | undefined;
  return row && row.until > now ? row.until : 0;
}

/**
 * Who answers for this agent's work. It may have left the room or run out of
 * quota, and a message addressed to it then wakes nobody; someone who can still
 * be woken takes over, the lead first.
 */
export function reachableAgent(db: Database.Database, room: string, agent: string, now = Date.now()): string | null {
  const reachable = `(status != 'done' OR (wake_kind IS NOT NULL AND wake_id IS NOT NULL))`;
  const present = Boolean(db.prepare(`SELECT 1 FROM participants WHERE room = ? AND agent = ? AND ${reachable}`).get(room, agent));
  if (present && !outOfQuota(db, room, agent, now)) return agent;
  const others = db
    .prepare(
      `SELECT agent FROM participants
       WHERE room = ? AND agent NOT IN (?, 'github', 'human') AND wake_kind IS NOT NULL AND wake_id IS NOT NULL AND quota_until <= ?
       ORDER BY last_seen_at DESC`
    )
    .all(room, agent, now) as { agent: string }[];
  const leads = roomLeads(db, room);
  const other = others.find((row) => leads.has(row.agent)) ?? others[0];
  return other?.agent ?? (present ? agent : null);
}

/**
 * How many times an agent may be resumed for the same messages without reading
 * anything before the room stops trying. Waking is cheap for the server and expensive for the
 * agent: two ignored resumes are a problem to show, not to repeat.
 */
export const WAKE_ATTEMPT_LIMIT = 2;

/** Records the outcome of a wake so a silent failure cannot look like sleep. */
export function touchWake(
  db: Database.Database,
  room: string,
  agent: string,
  ok: boolean,
  error?: string
): void {
  db.prepare(`UPDATE participants SET wake_error = ? WHERE room = ? AND agent = ?`).run(
    ok ? null : (error ?? "wake failed").slice(0, 300),
    room,
    agent
  );
}

/** What the asker does when the human does not answer: goes ahead, waits, or waits with the plan. */
export const IF_NO_ANSWER = ["go", "wait", "plan"] as const;
export type IfNoAnswer = (typeof IF_NO_ANSWER)[number];

export interface OpenQuestion {
  n: number;
  messageId: number;
  agent: string;
  text: string;
  ifNoAnswer: IfNoAnswer | null;
  /** When the asker goes ahead alone, for a "go" question. */
  goesAt?: number;
  /** When the human is reminded, for a question that waits. */
  remindAt?: number;
  /** What the asker said since the human last spoke: a question often points at "the plan above". */
  context?: string[];
}

const QUESTION = /\[FOR YOU #(\d+)\]/g;
const CLOSED = /\[CLOSED #(\d+)\]/g;
/** A question nobody answered in a day is stale; if it still matters, the lead asks again. */
const QUESTION_TTL_MS = 24 * 3_600_000;

/** Ends what the human sent to every open room at once. */
export const ALL_ROOMS = "[ALL ROOMS]";

/** The console's own note about a gate request, or a word to every room: neither answers a question. */
const NOTICE = /^(Approved|Denied) #\d+|\[ALL ROOMS\]\s*$/;

const numbers = (text: string, pattern: RegExp) => [...text.matchAll(pattern)].map((match) => Number(match[1]));

const GOES_AHEAD = /\b(?:if no answer|sem resposta|se (?:voc[eê] |vc )?n[aã]o responder)\b/i;
const PLAN = "[PLAN]";
const NEEDS_OK = "[NEEDS YOUR OK]";
/** What the tag was called before; rooms already open still know it by this name. */
const OLD_NEEDS_OK = "[WAITS]";
/** "If no answer, I wait": the asker said it will not go ahead alone. */
const WAITS_FOR_ANSWER = new RegExp(`${GOES_AHEAD.source}[^.?!\\n]*\\b(?:wait|hold|stop|espero|esperamos|aguardo|aguardamos|paro|paramos)\\b`, "i");
/** The words the charter asks for win over a "wait" after them: the recommendation itself may be to wait for someone. */
const GOES_WITH_IT = /\bif no answer,? i(?:['’]ll| will)? go with it\b/i;
/**
 * What the wording says, for an asker that does not send `ifNoAnswer`: sessions
 * opened before the field existed, and questions already stored.
 */
function impliedAnswer(text: string): IfNoAnswer | null {
  if (text.includes(PLAN)) return "plan";
  if (text.includes(NEEDS_OK) || text.includes(OLD_NEEDS_OK)) return "wait";
  if (WAITS_FOR_ANSWER.test(text) && !GOES_WITH_IT.test(text)) return "wait";
  return GOES_AHEAD.test(text) ? "go" : null;
}
const ANSWER_WINDOW_MS = 15 * 60_000;
/** Local hours when the human sleeps and nothing is gained by waiting. */
const NIGHT = { from: 0, to: 8 };
/** The human may come back to a plan days later. */
const PLAN_TTL_MS = 14 * 24 * 3_600_000;

const asksHuman = (text: string, declared?: IfNoAnswer) => Boolean(declared || text.includes("?")) && numbers(text, QUESTION).length > 0;

/**
 * Quoted text is nearly always something for the human to paste elsewhere, where
 * the ">" of each line comes along. Turns it into a code block, with the single
 * asterisks Slack and WhatsApp use for bold.
 */
export function unquoted(message: string): string {
  const out: string[] = [];
  let quote: string[] = [];
  let fenced = false;
  const flush = () => {
    if (!quote.length) return;
    const text = quote.join("\n").trim();
    out.push(text.includes("```") ? text : `\`\`\`\n${text.replace(/\*\*([^*\n]+)\*\*/g, "*$1*")}\n\`\`\``);
    quote = [];
  };
  for (const line of message.split("\n")) {
    const quoted = fenced ? null : /^ {0,3}>(?: (.*))?$/.exec(line);
    if (quoted) {
      quote.push(quoted[1] ?? "");
      continue;
    }
    flush();
    if (/^\s*```/.test(line)) fenced = !fenced;
    out.push(line);
  }
  flush();
  return out.join("\n");
}

/** A message that opens with the tag is meant as a question, even when its "?" was forgotten. */
const OPENS_AS_QUESTION = /^[\s*_]*\[FOR YOU #\d+\]/;

const FIELD = 'ifNoAnswer: "go" (it can be undone: you go ahead with your recommendation), "wait" (production, money, data, a message to someone outside) or "plan" (the plan)';

/** Every question says what happens without an answer, or the room stops on it for nothing. */
export function questionProblem(message: string, to?: string[], declared?: IfNoAnswer): string | null {
  if (to?.length && !to.includes("human")) {
    return declared ? 'Not sent: ifNoAnswer is only for a question to the human. Leave it out, or add "human" to `to`.' : null;
  }
  if (declared) {
    if (!numbers(message, QUESTION).length) return "Not sent: a question to the human starts with [FOR YOU #n], n counting up in this room. If this is an update, send it without ifNoAnswer.";
    const tagged = message.includes(PLAN) ? "plan" : message.includes(NEEDS_OK) ? "wait" : declared;
    return tagged === declared ? null : `Not sent: ifNoAnswer says "${declared}" and the tag in the text says "${tagged}". Keep the one you mean.`;
  }
  if (message.includes(OLD_NEEDS_OK) || (message.includes(NEEDS_OK) && !asksHuman(message) && !OPENS_AS_QUESTION.test(message))) {
    return `Not sent: a question that needs the human's ok is a [FOR YOU #n] with ifNoAnswer: "wait". In a plan or an update say it in plain words, such as "I will ask for your ok before each batch". Then send it again.`;
  }
  if (OPENS_AS_QUESTION.test(message) && !message.includes("?")) {
    return (
      "Not sent: this opens as a question but asks nothing, and the room would wait for nothing. " +
      `If you need an answer, send it with ${FIELD}. If it is an update, send it again without the [FOR YOU] tag.`
    );
  }
  if (!asksHuman(message) || impliedAnswer(message)) return null;
  return `Not sent: say what happens if the human does not answer, with ${FIELD}. Then send it again.`;
}

/** For an asker that still says it in words, which can be misread. */
export function questionNote(message: string, to?: string[], declared?: IfNoAnswer): string | null {
  if (declared || (to?.length && !to.includes("human")) || !asksHuman(message)) return null;
  return `Read from the wording as ifNoAnswer: "${impliedAnswer(message)}". Next time set the field on room_send; words can be misread. If this is wrong, send [CLOSED #n] and ask again with the field.`;
}

/**
 * A "go" question closes after 15 minutes,
 * or at once at night unless the human is around, and the asker is woken to go
 * ahead with its recommendation. Returns the rooms it wrote to.
 */
export function expireQuestions(db: Database.Database, now = Date.now()): string[] {
  const rooms = db
    .prepare("SELECT DISTINCT room FROM messages WHERE created_at > ? AND content LIKE '%[FOR YOU #%'")
    .all(now - QUESTION_TTL_MS) as { room: string }[];
  const humanAt = db.prepare("SELECT MAX(created_at) AS at FROM messages WHERE room = ? AND agent = 'human'");
  const hour = new Date(now).getHours();
  const night = hour >= NIGHT.from && hour < NIGHT.to;
  const touched: string[] = [];
  for (const { room } of rooms) {
    for (const question of openQuestions(db, room, now)) {
      if (!question.goesAt) continue;
      const { at } = humanAt.get(room) as { at: number | null };
      const asleep = night && now - (at ?? 0) > ANSWER_WINDOW_MS;
      if (!asleep && now < question.goesAt) continue;
      roomSend(db, {
        room,
        agent: "ai-room",
        message: `[CLOSED #${question.n}] No answer from the human${asleep ? " and it is night" : " in 15 minutes"}: go ahead with your recommendation and say so in the room.`,
        to: [question.agent],
      });
      touched.push(room);
    }
  }
  return touched;
}

/** Questions only the human can answer whose 15 minutes ran out after `since`. */
export function overdueQuestions(db: Database.Database, since: number, now = Date.now()): { room: string; question: OpenQuestion }[] {
  const asked = db
    .prepare("SELECT id, room FROM messages WHERE created_at > ? AND created_at <= ? AND agent != 'human' AND content LIKE '%[FOR YOU #%'")
    .all(since - ANSWER_WINDOW_MS, now - ANSWER_WINDOW_MS) as { id: number; room: string }[];
  const ids = new Set(asked.map((message) => message.id));
  return [...new Set(asked.map((message) => message.room))].flatMap((room) =>
    openQuestions(db, room, now)
      .filter((question) => ids.has(question.messageId))
      .map((question) => ({ room, question }))
  );
}

/**
 * The lead's [FOR YOU #n] questions the human has not answered yet. Every "#n"
 * in a human message answers n; a plain message answers the question when it
 * is the only one open. The lead takes one off with [CLOSED #n] when the answer
 * came another way.
 */
export function openQuestions(db: Database.Database, room: string, now = Date.now(), ttl = QUESTION_TTL_MS): OpenQuestion[] {
  const asked = db
    .prepare(
      `SELECT id, agent, content, created_at, if_no_answer FROM messages
        WHERE room = ? AND agent != 'human' AND created_at > ? AND (content LIKE '%[FOR YOU #%' OR content LIKE '%[CLOSED #%')
        ORDER BY id`
    )
    .all(room, now - ttl) as { id: number; agent: string; content: string; created_at: number; if_no_answer: IfNoAnswer | null }[];
  if (!asked.length) return [];
  const replies = db
    .prepare(`SELECT id, content FROM messages WHERE room = ? AND agent = 'human' AND id > ? ORDER BY id`)
    .all(room, asked[0].id) as { id: number; content: string }[];
  const events = [
    ...asked.map((m) => ({ id: m.id, ask: m })),
    ...replies.map((m) => ({ id: m.id, reply: m.content.trim() })),
  ].sort((a, b) => a.id - b.id);
  const open = new Map<number, OpenQuestion>();
  for (const event of events) {
    if ("ask" in event && event.ask) {
      for (const n of numbers(event.ask.content, CLOSED)) open.delete(n);
      // Without a question mark it is an update wearing the tag; the human has nothing to answer.
      const { id: messageId, agent, content, created_at, if_no_answer } = event.ask;
      if (!asksHuman(content, if_no_answer ?? undefined)) continue;
      const ifNoAnswer = if_no_answer ?? impliedAnswer(content);
      const due = { [ifNoAnswer === "go" ? "goesAt" : "remindAt"]: created_at + ANSWER_WINDOW_MS };
      for (const n of numbers(content, QUESTION)) {
        open.set(n, { n, messageId, agent, text: content.trim(), ifNoAnswer, ...due });
      }
    } else if ("reply" in event && event.reply !== undefined) {
      // Commands and the console's own approval notices are not answers.
      if (event.reply.startsWith("/") || NOTICE.test(event.reply)) continue;
      const answered = numbers(event.reply, /(?:^|[\s,;(])#(\d+)\b/g);
      if (answered.length) answered.forEach((n) => open.delete(n));
      else if (open.size === 1) open.clear();
    }
  }
  const before = db.prepare(
    `SELECT content FROM messages
      WHERE room = ? AND agent = ? AND id < ?
        AND id > COALESCE((SELECT MAX(id) FROM messages WHERE room = ? AND agent = 'human' AND id < ?), 0)
      ORDER BY id DESC LIMIT 3`
  );
  return [...open.values()]
    .sort((a, b) => a.n - b.n)
    .map((q) => {
      const context = (before.all(room, q.agent, q.messageId, room, q.messageId) as { content: string }[]).map((m) => m.content.trim()).reverse();
      return context.length ? { ...q, context } : q;
    });
}

const YES =
  /^(?:(?:a|1)(?=\)?\s*(?:[,.;!]|$))|(?:ok(?:ay)?|sim|yes|go|segue|sigam?|aprovad[oa]|approved?|manda ver|bora|(?:pode|podem|vamos)(?=\s*(?:[,.;!]|$|seguir|ir\b|l[aá]\b|nessa|em frente|fazer|tocar|come[cç]ar|aplicar|mandar)))(?![\p{L}\d]))/iu;
/** Anything that limits the yes goes back to the lead, who brings the plan again. */
const RESERVED = /\?|(?<!\p{L})(?:mas|por[eé]m|exceto|menos|antes|n[aã]o|espera|como|qual|quais|explica|depois|muda|troca|but|except|unless|before|not|don't|wait|hold)(?!\p{L})/iu;

/** The plan this human message says a plain yes to, if any. */
function approvedPlan(db: Database.Database, room: string, message: string): OpenQuestion | null {
  if (NOTICE.test(message)) return null;
  const open = openQuestions(db, room, Date.now(), PLAN_TTL_MS);
  const plans = open.filter((question) => question.ifNoAnswer === "plan");
  if (!plans.length) return null;
  for (const part of message.trim().split(/(?:^|\s)(?=#\d+\b)/)) {
    const [, n, said] = /^(?:#(\d+)\b)?[\s:,.-]*([\s\S]*)$/.exec(part.trim()) ?? [];
    const plan = n ? plans.find((question) => question.n === Number(n)) : open.length === 1 ? plans[0] : undefined;
    if (plan && YES.test(said) && !RESERVED.test(said)) return plan;
  }
  return null;
}

export function roomMessageCount(db: Database.Database, room: string): number {
  const row = db.prepare(`SELECT COUNT(*) as count FROM messages WHERE room = ?`).get(room) as {
    count: number;
  };
  return row.count;
}

export function roomExists(db: Database.Database, room: string): boolean {
  return Boolean(db.prepare(`SELECT 1 FROM rooms WHERE name = ?`).get(room));
}

export function recordAgentSessions(db: Database.Database, room: string, sessions: Record<string, string>): void {
  const upsert = db.prepare(
    `INSERT INTO agent_sessions (room, agent, session_id, updated_at) VALUES (?, ?, ?, ?)
       ON CONFLICT(room, agent) DO UPDATE SET session_id = excluded.session_id, updated_at = excluded.updated_at`
  );
  for (const [agent, id] of Object.entries(sessions)) upsert.run(room, agent, id, Date.now());
}

export function agentSessions(db: Database.Database, room: string): Record<string, string> {
  const rows = db.prepare(`SELECT agent, session_id FROM agent_sessions WHERE room = ?`).all(room) as { agent: string; session_id: string }[];
  return Object.fromEntries(rows.map((row) => [row.agent, row.session_id]));
}

export function roomWho(
  db: Database.Database,
  params: { room: string },
  now = Date.now()
): (ParticipantInfo & { unread: number; unreadLate: boolean })[] {
  const rows = db
    .prepare(
      `SELECT p.room, p.agent, p.harness, p.role, p.joined_at as joinedAt,
              p.last_seen_at as lastSeenAt, p.active, p.status, p.status_detail as statusDetail,
              p.status_updated_at as statusUpdatedAt, p.wake_kind as wakeKind,
              p.wake_id as wakeId, p.wake_error as wakeError,
              (SELECT COUNT(*) FROM messages m
                WHERE m.room = p.room
                  AND m.agent != p.agent
                  AND m.id > COALESCE(
                        (SELECT c.last_message_id FROM cursors c
                          WHERE c.room = p.room AND c.agent = p.agent), 0)
              ) as unread
       FROM participants p WHERE p.room = ? ORDER BY p.last_seen_at DESC`
    )
    .all(params.room) as (ParticipantRow & { unread: number })[];

  return rows.map((row) => ({
    ...toParticipant(row),
    unread: row.unread,
    unreadLate:
      row.unread > 0 &&
      Boolean(row.active) &&
      row.status === "working" &&
      // Some names only post, such as a bridge from another chat; they never read.
      row.wakeKind !== null &&
      unreadCalls(db, params.room, row.agent).messages.some((message) => now - message.createdAt > UNREAD_LATE_MS),
  }));
}

export function roomLeave(
  db: Database.Database,
  params: { room: string; agent: string }
): void {
  db.prepare(
    `UPDATE participants
     SET active = 0, last_seen_at = ?, status = 'done', status_detail = NULL,
         status_updated_at = ?, wake_kind = NULL, wake_id = NULL, wake_error = NULL
     WHERE room = ? AND agent = ?`
  ).run(Date.now(), Date.now(), params.room, params.agent);
  // Nobody is left to run what it asked for.
  db.prepare("UPDATE approvals SET status = 'used' WHERE room = ? AND agent = ? AND status = 'pending'").run(params.room, params.agent);
}

export function roomList(
  db: Database.Database,
  params: { query?: string; limit?: number }
): RoomListInfo[] {
  const tokens = (params.query ?? "")
    .trim()
    .toLocaleLowerCase()
    .split(/\s+/)
    .filter(Boolean);
  const clauses = tokens.map(() => `LOWER(r.name) LIKE ? ESCAPE '\\'`);
  const escapeLike = (token: string) => token.replace(/[\\%_]/g, "\\$&");
  const args: unknown[] = tokens.map((token) => `%${escapeLike(token)}%`);
  args.push(params.limit ?? 50);

  return db
    .prepare(
      `SELECT r.name, r.created_at as createdAt,
              MAX(r.created_at, COALESCE(MAX(m.created_at), 0), COALESCE(MAX(p.last_seen_at), 0))
                as lastActivityAt,
              COUNT(DISTINCT p.agent) as participantCount,
              COUNT(DISTINCT CASE WHEN p.active = 1 THEN p.agent END) as activeParticipantCount
       FROM rooms r
       LEFT JOIN messages m ON m.room = r.name
       LEFT JOIN participants p ON p.room = r.name
       ${clauses.length ? `WHERE ${clauses.join(" AND ")}` : ""}
       GROUP BY r.name, r.created_at
       ORDER BY lastActivityAt DESC, r.name ASC
       LIMIT ?`
    )
    .all(...args) as RoomListInfo[];
}

export function roomSetStatus(
  db: Database.Database,
  params: { room: string; agent: string; status: AgentStatus; detail?: string | null }
): ParticipantInfo {
  ensureRoom(db, params.room, false);
  const participant = getParticipant(db, params.room, params.agent);
  if (!participant) {
    throw new Error(`Agent "${params.agent}" has not joined room "${params.room}".`);
  }

  if (params.status === "done") {
    const open = db
      .prepare("SELECT repo, number FROM pr_watches WHERE room = ? AND agent = ?")
      .all(params.room, params.agent) as { repo: string; number: number }[];
    if (open.length) {
      throw new Error(
        `Not done: ${open.map((w) => `${w.repo}#${w.number}`).join(", ")} is still open. Go idle with room_idle; ai-room wakes you on its next change, and the watch ends when it merges or closes.`
      );
    }
  }

  const now = Date.now();
  // The wake target says HOW this session can be reached; the status says
  // WHETHER waking it is useful. Dropping the target on every status change
  // confused the two: an agent that reported approval_required lost the only
  // route back to it, and stayed unreachable with messages waiting even after
  // the approval was answered. Only leaving the room clears it.
  db.prepare(
    `UPDATE participants
     SET status = ?, status_detail = ?, status_updated_at = ?, last_seen_at = ?,
         active = CASE WHEN ? = 'done' THEN 0 ELSE 1 END
     WHERE room = ? AND agent = ?`
  ).run(params.status, params.detail ?? null, now, now, params.status, params.room, params.agent);
  return getParticipant(db, params.room, params.agent)!;
}

/**
 * Rooms where `agent` is still an active participant, with the number of
 * messages it has not yet consumed. Backs `GET /active`, which harness stop
 * hooks poll to decide whether an agent is allowed to end its turn.
 */
export function agentActiveRooms(
  db: Database.Database,
  agent: string
): ActiveRoomInfo[] {
  return db
    .prepare(
      `SELECT p.room, p.role, p.status, p.status_detail as statusDetail,
              p.last_seen_at as lastSeenAt,
              (p.wake_kind IS NOT NULL AND p.wake_id IS NOT NULL) as wakeRegistered,
              (SELECT COUNT(*) FROM messages m
                WHERE m.room = p.room
                  AND m.agent != p.agent
                  AND m.id > COALESCE(
                        (SELECT c.last_message_id FROM cursors c
                          WHERE c.room = p.room AND c.agent = p.agent), 0)
              ) as unread
       FROM participants p
       WHERE p.agent = ? AND p.active = 1
       ORDER BY p.last_seen_at DESC`
    )
    .all(agent) as ActiveRoomInfo[];
}

function parseJson<T>(raw: string | null, fallback: T): T {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

interface CharterRow {
  room: string;
  brief: string | null;
  conventions: string | null;
  conventionPreset: string | null;
  tools: string | null;
  roster: string | null;
  proposal: string | null;
  cwd: string | null;
  knowledge: string | null;
  mandate: number;
  createdAt: number;
  updatedAt: number;
}

/**
 * A preset's text is copied into the room when it opens, so a room opened
 * before a convention changed would keep the old rules for good. Text that
 * still starts as the preset does came from it, and reads as its current
 * version; text written by hand stays as written.
 */
function currentConventions(preset: string | null, stored: string | null): string | null {
  let current: string | null = null;
  try {
    current = resolveConvention(preset);
  } catch {
    return stored;
  }
  if (!current || !stored) return stored;
  return stored.slice(0, 80) === current.slice(0, 80) ? current : stored;
}

export function roomCharter(
  db: Database.Database,
  room: string
): RoomCharter | null {
  const row = db
    .prepare(
      `SELECT room, brief, conventions, convention_preset as conventionPreset,
              tools, roster, proposal, cwd, knowledge, mandate, created_at as createdAt, updated_at as updatedAt
       FROM room_profiles WHERE room = ?`
    )
    .get(room) as CharterRow | undefined;
  if (!row) return null;
  return {
    ...row,
    conventions: currentConventions(row.conventionPreset, row.conventions),
    tools: parseJson<ToolDeclaration[]>(row.tools, []),
    roster: parseJson<RosterEntry[]>(row.roster, []),
    proposal: parseJson<Proposal | null>(row.proposal, null),
    mandate: row.mandate > 0,
  };
}

/** Only the human sets it, from the console or by approving a plan: an agent cannot hand itself a mandate. */
export type Mandate = "plan" | "typed";

export function roomMandate(db: Database.Database, room: string): Mandate | null {
  const row = db.prepare(`SELECT mandate FROM room_profiles WHERE room = ?`).get(room) as { mandate: number } | undefined;
  return row?.mandate === 2 ? "typed" : row?.mandate ? "plan" : null;
}

const MERGE_FORM = "`gh pr merge <number> --repo <owner/name> --squash --match-head-commit <sha>`, alone in its command";

/** What the human wrote once for every mandate in this room's folder, such as who may deploy. */
export function standingMandate(db: Database.Database, room: string): string | null {
  const row = db.prepare(`SELECT cwd FROM room_profiles WHERE room = ?`).get(room) as { cwd: string | null } | undefined;
  const text = row?.cwd ? folderSetting<string>("mandate", row.cwd) : undefined;
  return typeof text === "string" && text.trim() ? text.trim() : null;
}

/** The human's standing words come last and win over the general rule before them. */
const standing = (db: Database.Database, room: string) => {
  const text = standingMandate(db, room);
  return text ? `\n\nThe human's standing words for rooms in this folder, which go before the rules above: ${text}` : "";
};

/** Turns the mandate on or off as the human typed it, and tells the room. */
export function typeMandate(db: Database.Database, room: string, on: boolean): void {
  setRoomMandate(db, room, on ? "typed" : null);
  roomSend(db, {
    room,
    agent: "human",
    origin: "human",
    message: on
      ? `[MANDATE ON] Carry the work to the end without asking me, merging this room's own pull requests included: ${MERGE_FORM}, once its checks are green and the findings answered. Where the repository asks for an approval, wait for it; go around that only if I told you to in this room. Other production changes, secrets and pushes to main still wait for me; for anything else decide, note it as [DECISION], and keep going.${standing(db, room)}`
      : "[MANDATE OFF] Ask me again before what is not routine.",
  });
}

export function setRoomMandate(db: Database.Database, room: string, mandate: Mandate | null): void {
  ensureRoom(db, room, false, "No such room.");
  const now = Date.now();
  db.prepare(
    `INSERT INTO room_profiles (room, mandate, created_at, updated_at) VALUES (?, ?, ?, ?)
     ON CONFLICT(room) DO UPDATE SET mandate = excluded.mandate, updated_at = excluded.updated_at`
  ).run(room, mandate === "typed" ? 2 : mandate ? 1 : 0, now, now);
}

/**
 * The charter as one agent should receive it: the shared parts, plus that
 * agent's own role pulled out of the roster and the teammates it should expect.
 * This is what removes the "you are X, you will help Y" message a human
 * otherwise retypes into every agent.
 */
export function roomBriefing(
  db: Database.Database,
  room: string,
  agent: string
): AgentBriefing | null {
  const charter = roomCharter(db, room);
  if (!charter) return null;
  const you = charter.roster.find((entry) => entry.agent === agent) ?? null;
  return {
    ...charter,
    ...(charter.mandate && standingMandate(db, room) ? { mandateRules: standingMandate(db, room)! } : {}),
    you,
    teammates: charter.roster.filter((entry) => entry.agent !== agent),
  };
}

export function roomSetCharter(
  db: Database.Database,
  params: {
    room: string;
    brief?: string | null;
    conventionPreset?: string | null;
    conventions?: string | null;
    tools?: (string | ToolDeclaration)[];
    roster?: RosterEntry[];
    proposal?: Proposal | null;
    cwd?: string;
    knowledge?: string | null;
  }
): RoomCharter {
  ensureRoom(db, params.room, false, "Call room_join first to create it.");

  const existing = roomCharter(db, params.room);
  const now = Date.now();

  // An explicit `conventions` string wins; otherwise a preset name expands to
  // its text. Passing neither leaves whatever the room already had.
  const preset =
    params.conventionPreset !== undefined
      ? params.conventionPreset
      : existing?.conventionPreset ?? null;
  const conventions =
    params.conventions !== undefined
      ? params.conventions
      : params.conventionPreset !== undefined
        ? resolveConvention(preset)
        : existing?.conventions ?? null;

  const tools =
    params.tools !== undefined
      ? params.tools.map((tool) => (typeof tool === "string" ? resolveTool(tool) : tool))
      : existing?.tools ?? [];
  const roster = params.roster !== undefined ? params.roster : existing?.roster ?? [];
  const brief = params.brief !== undefined ? params.brief : existing?.brief ?? null;
  const proposal = params.proposal !== undefined ? params.proposal : existing?.proposal ?? null;
  const cwd = params.cwd ?? existing?.cwd ?? null;
  const knowledge = params.knowledge !== undefined ? params.knowledge : existing?.knowledge ?? null;

  db.prepare(
    `INSERT INTO room_profiles
       (room, brief, conventions, convention_preset, tools, roster, proposal, cwd, knowledge, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(room) DO UPDATE SET
       brief = excluded.brief,
       conventions = excluded.conventions,
       convention_preset = excluded.convention_preset,
       tools = excluded.tools,
       roster = excluded.roster,
       proposal = excluded.proposal,
       cwd = excluded.cwd,
       knowledge = excluded.knowledge,
       updated_at = excluded.updated_at`
  ).run(
    params.room,
    brief,
    conventions,
    preset,
    JSON.stringify(tools),
    JSON.stringify(roster),
    proposal ? JSON.stringify(proposal) : null,
    cwd,
    knowledge,
    existing?.createdAt ?? now,
    now
  );
  // A participant keeps the role it joined with, so a roster that moves the
  // lead would otherwise leave the old role on record and the console hearing
  // the wrong voice.
  if (params.roster !== undefined) {
    const setRole = db.prepare("UPDATE participants SET role = ? WHERE room = ? AND agent = ?");
    for (const entry of roster) setRole.run(entry.role ?? null, params.room, entry.agent);
  }

  return roomCharter(db, params.room)!;
}
