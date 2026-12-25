import readline from "node:readline/promises";
import { openDb } from "./db/index.js";
import { detectMultiplexer, liveSessions, workspaceName } from "./session.js";
import { ALL_ROOMS, roomExists, roomList } from "./store.js";

const USAGE = 'usage: ai-room say <room> "message" | ai-room say --all "message"';

/** Which rooms a `say` reaches, and the text each gets; an error is what to tell the human. */
export function planSay(argv: string[], open: string[], exists: (room: string) => boolean): { rooms: string[]; message: string } | { error: string } {
  const all = argv[0] === "--all";
  const message = argv.slice(1).join(" ").trim();
  if (!argv[0] || (!all && argv[0].startsWith("--")) || !message) return { error: USAGE };
  if (all) return open.length ? { rooms: open, message: `${message}\n\n${ALL_ROOMS}` } : { error: "no room is open." };
  return exists(argv[0]) ? { rooms: [argv[0]], message } : { error: `no room called "${argv[0]}". ai-room rooms --names lists them.` };
}

/** Speaks as the human, so it only answers to a person at a terminal, never to an agent's shell. */
export async function say(argv: string[], baseUrl: string): Promise<boolean> {
  if (process.env.AI_ROOM_AGENT || !process.stdin.isTTY || !process.stdout.isTTY) {
    console.error("ai-room say writes as the human: run it yourself, in a terminal.");
    return false;
  }
  const db = openDb();
  const driver = detectMultiplexer();
  const live = new Set(driver ? liveSessions(driver) : []);
  const open = roomList(db, { limit: -1 }).map((room) => room.name).filter((room) => live.has(workspaceName(room)));
  const plan = planSay(argv, open, (room) => roomExists(db, room));
  if ("error" in plan) {
    console.error(plan.error);
    return false;
  }
  const { rooms, message } = plan;
  console.log(`${message}\n\nto ${rooms.length} room${rooms.length > 1 ? "s" : ""}:\n${rooms.map((room) => `  ${room}`).join("\n")}\n`);
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  const answer = await rl.question("Send? [y/N] ");
  rl.close();
  if (!/^(y|yes|s|sim)$/i.test(answer.trim())) {
    console.error("nothing was sent.");
    return false;
  }
  const results = await Promise.all(
    rooms.map(async (room) => {
      try {
        const sent = await fetch(`${baseUrl}/say`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ room, agent: "human", message }),
        });
        return { room, error: sent.ok ? null : `status ${sent.status}` };
      } catch {
        return { room, error: "the server does not answer (ai-room service status)" };
      }
    })
  );
  for (const { room, error } of results) (error ? console.error : console.log)(`  ${error ? `✗ ${room}: ${error}` : `✓ ${room}`}`);
  return results.every(({ error }) => !error);
}
