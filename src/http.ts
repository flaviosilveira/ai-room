import { execFile } from "node:child_process";
import type Database from "better-sqlite3";
import { createMcpExpressApp } from "@modelcontextprotocol/sdk/server/express.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { requestApproval } from "./approvals.js";
import express from "express";
import type { Express } from "express";
import { createAiRoomServer } from "./server.js";
import { roomMandate,
  agentActiveRooms,
  collectOrphanAttachments,
  createAttachment,
  markRead,
  roomHistory,
  mentionedAgents,
  openQuestions,
  expireQuestions,
  overdueQuestions,
  roomCharter,
  roomSend,
  roomWho,
} from "./store.js";
import { MAX_ATTACHMENT_BYTES } from "./attachments.js";
import { VERSION } from "./version.js";
import { TOOL_CATALOG } from "./catalog.js";
import { RoomWaitRegistry, withWaitLiveness } from "./wait.js";
import { WakeService } from "./wake.js";
import { QUOTA_POLL_MS, QuotaMonitor, agyUsage } from "./quota.js";
import { NUDGE_POLL_MS, Nudger } from "./nudge.js";
import { agentPanes } from "./session.js";
import { PR_POLL_MS, ghFetchPr, ghViewer, pollPrWatches } from "./prwatch.js";

/** A question left waiting shows up on the desktop, whatever room the human is looking at. */
function notifyDesktop(title: string, text: string): void {
  if (process.platform !== "darwin") return;
  const script = "on run argv\ndisplay notification (item 2 of argv) with title (item 1 of argv)\nend run";
  execFile("osascript", ["-e", script, title, text], () => {});
}

export function createHttpApp(
  db: Database.Database,
  wakeService: WakeService = new WakeService()
): Express {
  const app = createMcpExpressApp({ host: "127.0.0.1" });
  const startedAt = Date.now();
  const waitRegistry = new RoomWaitRegistry();

  app.get("/health", (_req, res) => {
    try {
      db.prepare("SELECT 1").get();
      res.json({
        ok: true,
        name: "ai-room",
        version: VERSION,
        uptimeMs: Date.now() - startedAt,
        database: "ok",
        mcpEndpoint: "/mcp",
      });
    } catch {
      res.status(503).json({
        ok: false,
        name: "ai-room",
        version: VERSION,
        database: "error",
        mcpEndpoint: "/mcp",
      });
    }
  });

  // Polled by harness stop hooks to decide whether an agent may end its turn.
  // Deliberately unauthenticated and read-only: it is bound to 127.0.0.1 and
  // exposes nothing a local caller cannot already read from the SQLite file.
  app.get("/active", (req, res) => {
    const agent = typeof req.query.agent === "string" ? req.query.agent : "";
    if (!agent) {
      res.status(400).json({ ok: false, error: "query parameter 'agent' is required" });
      return;
    }
    try {
      const rooms = agentActiveRooms(db, agent).map((entry) => ({
        ...entry,
        waitActive: waitRegistry.isWaiting(entry.room, agent),
      }));
      const room = typeof req.query.room === "string" ? req.query.room : undefined;
      const scoped = room ? rooms.filter((entry) => entry.room === room) : rooms;
      res.json({
        ok: true,
        agent,
        active: scoped.length > 0,
        unread: scoped.reduce((total, entry) => total + entry.unread, 0),
        rooms: scoped,
      });
    } catch (error) {
      res.status(500).json({
        ok: false,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  });

  // What the server can actually observe about a room's participants: the last
  // status each agent published, plus live wait and unread, which the server
  // knows first-hand. The console renders this instead of repeating a status
  // whose evidence expired.
  app.get("/who", (req, res) => {
    const room = typeof req.query.room === "string" ? req.query.room : "";
    if (!room) {
      res.status(400).json({ ok: false, error: "query parameter 'room' is required" });
      return;
    }
    try {
      res.json({
        ok: true,
        room,
        participants: withWaitLiveness(room, roomWho(db, { room }), waitRegistry),
      });
    } catch (error) {
      res.status(500).json({ ok: false, error: error instanceof Error ? error.message : String(error) });
    }
  });

  app.get("/questions", (req, res) => {
    const room = typeof req.query.room === "string" ? req.query.room : "";
    if (!room) {
      res.status(400).json({ ok: false, error: "query parameter 'room' is required" });
      return;
    }
    res.json({ ok: true, questions: openQuestions(db, room), knowledge: roomCharter(db, room)?.knowledge ?? null, mandate: Boolean(roomMandate(db, room)) });
  });

  // The human channel. `origin` is set here, server-side, so an agent can never
  // claim to be the human: room_send over MCP always writes "agent".
  // The console uploads the bytes itself: the server may run as a LaunchAgent
  // that macOS does not let read the human's Desktop, and a path from a client
  // is never something the server should open.
  app.post(
    "/attachments",
    express.raw({ type: () => true, limit: MAX_ATTACHMENT_BYTES }),
    (req, res) => {
      const room = typeof req.query.room === "string" ? req.query.room : "";
      const name = typeof req.query.name === "string" ? req.query.name : undefined;
      if (!room || !Buffer.isBuffer(req.body)) {
        res.status(400).json({ ok: false, error: "room and a binary body are required" });
        return;
      }
      try {
        res.json({ ok: true, attachment: createAttachment(db, { room, bytes: req.body, name }) });
      } catch (error) {
        res.status(400).json({ ok: false, error: error instanceof Error ? error.message : String(error) });
      }
    }
  );

  const orphanTimer = setInterval(() => {
    try {
      collectOrphanAttachments(db);
    } catch {
      /* retried on the next tick */
    }
  }, 10 * 60 * 1000);
  orphanTimer.unref();

  let overdueSince = Date.now();
  const questionTimer = setInterval(() => {
    try {
      const now = Date.now();
      for (const room of expireQuestions(db, now)) {
        waitRegistry.notify(room);
        wakeService.wakeRoom(db, room);
      }
      for (const { room, question } of overdueQuestions(db, overdueSince, now)) {
        notifyDesktop(`${room} is waiting for you`, question.text.slice(0, 160));
      }
      overdueSince = now;
    } catch {
      /* retried on the next tick */
    }
  }, 60_000);
  questionTimer.unref();

  const quota = new QuotaMonitor(db, {
    panes: agentPanes,
    agyUsage,
    onMessage: (room) => {
      waitRegistry.notify(room);
      wakeService.wakeRoom(db, room);
    },
  });
  let checkingQuota = false;
  const quotaTimer = setInterval(() => {
    if (checkingQuota) return;
    checkingQuota = true;
    quota
      .check()
      .catch(() => {
        /* retried on the next tick */
      })
      .finally(() => {
        checkingQuota = false;
      });
  }, QUOTA_POLL_MS);
  quotaTimer.unref();

  const nudger = new Nudger(db, { panes: agentPanes });
  let nudging = false;
  const nudgeTimer = setInterval(() => {
    if (nudging) return;
    nudging = true;
    nudger
      .check()
      .then((done) => done.forEach((line) => console.error(`[nudge] ${line}`)))
      .catch(() => {
        /* retried on the next tick */
      })
      .finally(() => {
        nudging = false;
      });
  }, NUDGE_POLL_MS);
  nudgeTimer.unref();

  let polling = false;
  let viewer = "";
  const prTimer = setInterval(() => {
    if (polling) return;
    polling = true;
    (viewer ? Promise.resolve(viewer) : ghViewer())
      .then((login) => {
        viewer = login;
        return pollPrWatches(
          db,
          ghFetchPr,
          (room) => {
            waitRegistry.notify(room);
            wakeService.wakeRoom(db, room);
          },
          { viewer }
        );
      })
      .catch(() => {
        /* retried on the next tick */
      })
      .finally(() => {
        polling = false;
      });
  }, PR_POLL_MS);
  prTimer.unref();

  app.post("/say", express.json(), (req, res) => {
    const room = typeof req.body?.room === "string" ? req.body.room : "";
    const message = typeof req.body?.message === "string" ? req.body.message : "";
    const agent = typeof req.body?.agent === "string" ? req.body.agent : "human";
    const attachmentIds = Array.isArray(req.body?.attachmentIds)
      ? (req.body.attachmentIds as unknown[]).filter((id): id is string => typeof id === "string")
      : [];
    if (!room || (!message && !attachmentIds.length)) {
      res.status(400).json({ ok: false, error: "room and message are required" });
      return;
    }
    try {
      const sent = roomSend(db, { room, agent, message, origin: "human", attachmentIds, to: mentionedAgents(db, room, message) });
      // Wake every waiter immediately instead of letting them sit out the hold,
      // and resume anyone who went idle — they have no way to notice by themselves.
      waitRegistry.notify(room);
      wakeService.wakeRoom(db, room);
      res.json({ ok: true, message: sent });
    } catch (error) {
      res.status(400).json({
        ok: false,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  });

  // The gate hook files what it stopped an agent from doing. It can only ask:
  // answers come from the console, which writes them itself, so nothing that
  // reaches this port can approve anything.
  app.post("/gate/request", express.json(), (req, res) => {
    const room = typeof req.body?.room === "string" ? req.body.room : "";
    const agent = typeof req.body?.agent === "string" ? req.body.agent : "";
    const action = typeof req.body?.action === "string" ? req.body.action.slice(0, 9000) : "";
    const reason = typeof req.body?.reason === "string" ? req.body.reason.slice(0, 300) : undefined;
    const tier = req.body?.tier === "lead" ? "lead" : "human";
    try {
      if (!room || !agent || !action || !roomWho(db, { room }).some((p) => p.agent === agent)) throw new Error();
      res.json({ ok: true, ...requestApproval(db, { room, agent, action, reason, tier }) });
    } catch {
      res.status(400).json({ ok: false, error: "room, a participant agent and action are required" });
    }
  });

  // After the console writes something itself (an approval, a plan), this
  // brings back whoever it was for. It sends nothing: an agent with nothing
  // unread for it stays asleep.
  app.post("/wake", express.json(), (req, res) => {
    const room = typeof req.body?.room === "string" ? req.body.room : "";
    if (!room) {
      res.status(400).json({ ok: false, error: "room is required" });
      return;
    }
    waitRegistry.notify(room);
    wakeService.wakeRoom(db, room);
    res.json({ ok: true });
  });

  // Live feed for the console: replays recent history, then streams new
  // messages and participant status as they land.
  app.get("/stream", (req, res) => {
    const room = typeof req.query.room === "string" ? req.query.room : "";
    if (!room) {
      res.status(400).json({ ok: false, error: "query parameter 'room' is required" });
      return;
    }

    res.writeHead(200, {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    });

    const send = (event: string, data: unknown) => {
      res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    };

    // Whoever is watching this feed is reading the room, so their cursor moves
    // with it. Without this the console's viewer accumulated "unread" forever.
    const viewer = typeof req.query.agent === "string" && req.query.agent ? req.query.agent : "human";
    const backlog = Number(req.query.backlog ?? 20);
    // A reconnecting console says where it stopped, and gets exactly what it missed.
    const after = Number(req.query.after);
    const replay = Number.isFinite(after) && after > 0
      ? roomHistory(db, { room, after, limit: 200 })
      : roomHistory(db, { room, limit: Number.isFinite(backlog) ? backlog : 20 });
    let lastId = Number.isFinite(after) && after > 0 ? after : 0;
    // Roles first: the console decides from them which of the replayed
    // messages the human sees.
    send("status", withWaitLiveness(room, roomWho(db, { room }), waitRegistry));
    for (const message of replay) {
      send("message", message);
      lastId = Math.max(lastId, message.id);
    }
    const seen = (id: number) => {
      try {
        markRead(db, { room, agent: viewer, upToId: id });
      } catch {
        /* the viewer may not be a participant; nothing to mark */
      }
    };
    if (lastId) seen(lastId);

    let lastStatus = "";
    const poll = () => {
      try {
        // Status is small and changes rarely; diffing it avoids a chatty stream.
        // It goes first: its roles decide which of the new messages the console shows.
        const participants = withWaitLiveness(room, roomWho(db, { room }), waitRegistry);
        const fingerprint = JSON.stringify(
          participants.map((p) => [p.agent, p.role, p.status, p.statusDetail, p.active, p.waitActive, p.unread, p.unreadLate])
        );
        if (fingerprint !== lastStatus) {
          lastStatus = fingerprint;
          send("status", participants);
        }
        const fresh = roomHistory(db, { room, after: lastId, limit: 200 });
        for (const message of fresh) {
          send("message", message);
          lastId = Math.max(lastId, message.id);
        }
        if (fresh.length) seen(lastId);
      } catch (error) {
        send("error", { error: error instanceof Error ? error.message : String(error) });
      }
    };

    poll();
    send("ready", { room });
    const timer = setInterval(poll, 700);
    // Comment frames keep proxies and idle timers from closing the stream.
    const keepAlive = setInterval(() => res.write(": keep-alive\n\n"), 20_000);

    req.on("close", () => {
      clearInterval(timer);
      clearInterval(keepAlive);
      res.end();
    });
  });

  // Capability discovery without an MCP handshake, so external tooling never
  // has to inspect the compiled server to learn what ai-room offers.
  app.get("/tools", (_req, res) => {
    res.json({
      ok: true,
      name: "ai-room",
      version: VERSION,
      mcpEndpoint: "/mcp",
      count: TOOL_CATALOG.length,
      tools: TOOL_CATALOG,
    });
  });

  app.post("/mcp", async (req, res) => {
    // One service for the whole app: a fresh one per request would give every
    // request its own rate-limit window, and a burst of messages would resume
    // the same agent once per message.
    const server = createAiRoomServer(db, waitRegistry, wakeService);
    try {
      const transport = new StreamableHTTPServerTransport({
        sessionIdGenerator: undefined,
      });
      await server.connect(transport);
      await transport.handleRequest(req, res, req.body);
      res.on("close", () => {
        transport.close();
        server.close();
      });
    } catch (error) {
      console.error("Error handling MCP request:", error);
      if (!res.headersSent) {
        res.status(500).json({
          jsonrpc: "2.0",
          error: { code: -32603, message: "Internal server error" },
          id: null,
        });
      }
    }
  });

  app.get("/mcp", (_req, res) => {
    res.writeHead(405).end(
      JSON.stringify({
        jsonrpc: "2.0",
        error: { code: -32000, message: "Method not allowed." },
        id: null,
      })
    );
  });

  app.delete("/mcp", (_req, res) => {
    res.writeHead(405).end(
      JSON.stringify({
        jsonrpc: "2.0",
        error: { code: -32000, message: "Method not allowed." },
        id: null,
      })
    );
  });

  return app;
}
