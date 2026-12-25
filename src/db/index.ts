import Database from "better-sqlite3";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { assertSupportedRuntime } from "../preflight.js";

export function defaultDbPath(): string {
  return (
    process.env.AI_ROOM_DB_PATH ||
    path.join(os.homedir(), ".ai-room", "ai-room.sqlite")
  );
}

export function openDb(dbPath: string = defaultDbPath()): Database.Database {
  assertSupportedRuntime();
  if (dbPath !== ":memory:") {
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  }
  const db = new Database(dbPath);
  db.pragma("journal_mode = WAL");
  db.pragma("foreign_keys = ON");
  migrate(db);
  attachKnowledge(db, dbPath);
  return db;
}

/**
 * The knowledge bases live in a file of their own, attached as the `kb`
 * schema: what a company or project is, kept apart from the rooms' talk so it
 * can be read, backed up or moved on its own.
 */
export function knowledgePath(dbPath: string): string {
  if (process.env.AI_ROOM_KB_PATH) return process.env.AI_ROOM_KB_PATH;
  return dbPath === ":memory:" ? ":memory:" : path.join(path.dirname(dbPath), "knowledge.sqlite");
}

function attachKnowledge(db: Database.Database, dbPath: string): void {
  db.prepare("ATTACH DATABASE ? AS kb").run(knowledgePath(dbPath));
  db.exec(`
    CREATE TABLE IF NOT EXISTS kb.sections (
      project TEXT NOT NULL,
      section TEXT NOT NULL,
      body TEXT NOT NULL,
      updated_by TEXT,
      updated_at INTEGER NOT NULL,
      PRIMARY KEY (project, section)
    );
    CREATE TABLE IF NOT EXISTS kb.proposals (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      project TEXT NOT NULL,
      section TEXT NOT NULL,
      body TEXT NOT NULL,
      reason TEXT,
      proposed_by TEXT NOT NULL,
      room TEXT,
      status TEXT NOT NULL DEFAULT 'pending',
      created_at INTEGER NOT NULL,
      decided_at INTEGER
    );
  `);
}

function migrate(db: Database.Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS rooms (
      name TEXT PRIMARY KEY,
      created_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS participants (
      room TEXT NOT NULL REFERENCES rooms(name),
      agent TEXT NOT NULL,
      role TEXT,
      joined_at INTEGER NOT NULL,
      last_seen_at INTEGER NOT NULL,
      active INTEGER NOT NULL DEFAULT 1,
      status TEXT NOT NULL DEFAULT 'working',
      status_detail TEXT,
      status_updated_at INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (room, agent)
    );

    CREATE TABLE IF NOT EXISTS messages (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      room TEXT NOT NULL REFERENCES rooms(name),
      agent TEXT NOT NULL,
      origin TEXT NOT NULL DEFAULT 'agent',
      content TEXT NOT NULL,
      created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_messages_room_id ON messages(room, id);

    CREATE TABLE IF NOT EXISTS room_profiles (
      room TEXT PRIMARY KEY REFERENCES rooms(name),
      brief TEXT,
      conventions TEXT,
      convention_preset TEXT,
      tools TEXT,
      roster TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS room_summaries (
      room TEXT PRIMARY KEY REFERENCES rooms(name),
      summary TEXT NOT NULL,
      through_message_id INTEGER NOT NULL,
      updated_by TEXT,
      updated_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS attachments (
      id TEXT PRIMARY KEY,
      room TEXT NOT NULL REFERENCES rooms(name),
      sha256 TEXT NOT NULL,
      mime TEXT NOT NULL,
      ext TEXT NOT NULL,
      bytes INTEGER NOT NULL,
      width INTEGER,
      height INTEGER,
      name TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      purged_at INTEGER
    );
    CREATE INDEX IF NOT EXISTS idx_attachments_sha ON attachments(sha256);

    CREATE TABLE IF NOT EXISTS message_attachments (
      message_id INTEGER NOT NULL REFERENCES messages(id),
      attachment_id TEXT NOT NULL REFERENCES attachments(id),
      position INTEGER NOT NULL,
      PRIMARY KEY (message_id, position)
    );
    CREATE INDEX IF NOT EXISTS idx_message_attachments_attachment ON message_attachments(attachment_id);

    CREATE TABLE IF NOT EXISTS approvals (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      room TEXT NOT NULL REFERENCES rooms(name),
      agent TEXT NOT NULL,
      action TEXT NOT NULL,
      reason TEXT,
      status TEXT NOT NULL DEFAULT 'pending',
      created_at INTEGER NOT NULL,
      decided_at INTEGER
    );
    CREATE INDEX IF NOT EXISTS idx_approvals_room ON approvals(room, status);

    CREATE TABLE IF NOT EXISTS cursors (
      room TEXT NOT NULL REFERENCES rooms(name),
      agent TEXT NOT NULL,
      last_message_id INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (room, agent)
    );

    -- The harness session each agent was launched with, so a crash can resume it.
    CREATE TABLE IF NOT EXISTS agent_sessions (
      room TEXT NOT NULL,
      agent TEXT NOT NULL,
      session_id TEXT NOT NULL,
      updated_at INTEGER NOT NULL,
      PRIMARY KEY (room, agent)
    );

    -- Pull requests the server polls for an agent; snapshot is the last state seen.
    CREATE TABLE IF NOT EXISTS pr_watches (
      room TEXT NOT NULL,
      agent TEXT NOT NULL,
      repo TEXT NOT NULL,
      number INTEGER NOT NULL,
      snapshot TEXT,
      created_at INTEGER NOT NULL,
      PRIMARY KEY (room, repo, number)
    );
  `);

  ensureColumn(db, "participants", "status", "TEXT NOT NULL DEFAULT 'working'");
  ensureColumn(db, "participants", "status_detail", "TEXT");
  ensureColumn(db, "participants", "status_updated_at", "INTEGER NOT NULL DEFAULT 0");
  ensureColumn(db, "messages", "origin", "TEXT NOT NULL DEFAULT 'agent'");
  // JSON array of addressees; NULL is the whole room.
  ensureColumn(db, "messages", "recipients", "TEXT");
  ensureColumn(db, "messages", "if_no_answer", "TEXT");
  // Watches an agent did not ask for (a PR link it posted), when the head last
  // moved, and the stall nudges sent on that head.
  ensureColumn(db, "pr_watches", "auto", "INTEGER NOT NULL DEFAULT 0");
  ensureColumn(db, "pr_watches", "head_since", "INTEGER");
  ensureColumn(db, "pr_watches", "nudged_at", "INTEGER");
  ensureColumn(db, "pr_watches", "nudges", "INTEGER NOT NULL DEFAULT 0");
  ensureColumn(db, "room_profiles", "proposal", "TEXT");
  ensureColumn(db, "room_profiles", "cwd", "TEXT");
  ensureColumn(db, "room_profiles", "knowledge", "TEXT");
  ensureColumn(db, "room_profiles", "mandate", "INTEGER NOT NULL DEFAULT 0");
  ensureColumn(db, "approvals", "tier", "TEXT NOT NULL DEFAULT 'human'");
  ensureColumn(db, "approvals", "decided_by", "TEXT");
  // Identity and wake-up target. `harness` separates which CLI runs an instance
  // from who that instance is in the room, so one harness can hold several.
  ensureColumn(db, "participants", "harness", "TEXT");
  ensureColumn(db, "participants", "wake_kind", "TEXT");
  ensureColumn(db, "participants", "wake_id", "TEXT");
  ensureColumn(db, "participants", "wake_error", "TEXT");
  // Where the room stood when the agent chose to sleep. Only messages newer
  // than this may wake it, so going idle with something unread cannot turn into
  // a wake loop over the same message.
  ensureColumn(db, "participants", "idle_mark", "INTEGER NOT NULL DEFAULT 0");
  // Guard against resuming an agent over and over for something it never reads.
  ensureColumn(db, "participants", "wake_cursor", "INTEGER NOT NULL DEFAULT -1");
  ensureColumn(db, "participants", "wake_attempts", "INTEGER NOT NULL DEFAULT 0");
  // The newest message it was already woken for: a newer one is a new reason to try.
  ensureColumn(db, "participants", "wake_message", "INTEGER NOT NULL DEFAULT 0");
  ensureColumn(db, "participants", "woken_at", "INTEGER NOT NULL DEFAULT 0");
  ensureColumn(db, "participants", "quota_until", "INTEGER NOT NULL DEFAULT 0");
  ensureColumn(db, "participants", "quota_notice", "TEXT");
  ensureColumn(db, "participants", "quota_low", "INTEGER NOT NULL DEFAULT 0");
  ensureColumn(db, "participants", "compact_tried", "INTEGER NOT NULL DEFAULT 0");

  db.prepare(
    `UPDATE participants SET status_updated_at = last_seen_at WHERE status_updated_at = 0`
  ).run();
}

function ensureColumn(
  db: Database.Database,
  table: "participants" | "messages" | "room_profiles" | "approvals" | "pr_watches",
  column: string,
  definition: string
): void {
  const columns = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
  if (!columns.some((existing) => existing.name === column)) {
    db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
  }
}
