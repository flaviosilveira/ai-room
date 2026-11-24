import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { agentCommand } from "../src/invite.js";
import { claudeSessionFromTranscripts, roomInHistory } from "../src/restore.js";

describe("restore", () => {
  const saved = process.env.CLAUDE_CONFIG_DIR;
  afterEach(() => {
    if (saved === undefined) delete process.env.CLAUDE_CONFIG_DIR;
    else process.env.CLAUDE_CONFIG_DIR = saved;
  });

  it("continues a session instead of joining again", () => {
    const claude = agentCommand("r", "claude", undefined, { resume: "abc-123" })!;
    expect(claude.slice(claude.indexOf("--resume"), claude.indexOf("--resume") + 2)).toEqual(["--resume", "abc-123"]);
    expect(claude.at(-1)).toContain("restored");
    const codex = agentCommand("r", "codex", undefined, { resume: "th-1", model: "gpt" })!;
    expect(codex.slice(0, 2)).toEqual(["codex", "resume"]);
    expect(codex).toContain("th-1");
    expect(codex).toContain("gpt");
  });

  it("starts claude under the session id it was given", () => {
    const argv = agentCommand("r", "claude", undefined, { sessionId: "pinned-1" })!;
    expect(argv.slice(argv.indexOf("--session-id"), argv.indexOf("--session-id") + 2)).toEqual(["--session-id", "pinned-1"]);
  });

  it("takes the room a tab showed last", () => {
    const history = "ai-room alpha kb:x 0:agents\n...\n$ ai-room attach beta\nai-room beta kb:x\n";
    expect(roomInHistory(history, ["alpha", "beta"])).toBe("beta");
    expect(roomInHistory("nothing here", ["alpha"])).toBeNull();
    expect(roomInHistory("ai-room alpha-2 kb:x", ["alpha"])).toBeNull();
  });

  it("finds the transcript that speaks most as the agent in the room", () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "restore-"));
    process.env.CLAUDE_CONFIG_DIR = home;
    const cwd = "/work/repo.x";
    const dir = path.join(home, "projects", "-work-repo-x");
    fs.mkdirSync(dir, { recursive: true });
    const said = (agent: string, n: number) => `{"input":{"room":"room-a","agent":"${agent}"}}\n`.repeat(n);
    fs.writeFileSync(path.join(dir, "first.jsonl"), said("claude", 5) + said("claude-2", 1));
    fs.writeFileSync(path.join(dir, "second.jsonl"), said("claude-2", 9) + said("claude", 1));
    fs.writeFileSync(path.join(dir, "other.jsonl"), `{"input":{"room":"room-b","agent":"claude"}}\n`.repeat(50));
    expect(claudeSessionFromTranscripts(cwd, "room-a", "claude")).toBe("first");
    expect(claudeSessionFromTranscripts(cwd, "room-a", "claude-2")).toBe("second");
    expect(claudeSessionFromTranscripts(cwd, "room-z", "claude")).toBeNull();
    const later = path.join(dir, "later.jsonl");
    fs.writeFileSync(later, said("claude", 2));
    fs.utimesSync(later, new Date(), new Date(Date.now() + 60_000));
    expect(claudeSessionFromTranscripts(cwd, "room-a", "claude")).toBe("later");
  });
});
