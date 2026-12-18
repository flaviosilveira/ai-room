import { beforeEach, afterEach, describe, expect, it } from "vitest";

// The launcher reads the harnesses' real hooks files; these tests describe a machine without the gate.
process.env.AI_ROOM_HOOKS_HOME = "/nonexistent";
import type Database from "better-sqlite3";
import { openDb } from "../src/db/index.js";
import { roomBriefing, roomCharter, roomJoin, roomSetCharter, roomWho } from "../src/store.js";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { LAUNCHERS, invite, joinPrompt } from "../src/invite.js";
import { missingTools, resolveConvention, resolveTool } from "../src/presets.js";

describe("room charter", () => {
  let db: Database.Database;

  beforeEach(() => {
    db = openDb(":memory:");
    roomJoin(db, { room: "r", agent: "human", role: "host" });
    roomSetCharter(db, {
      room: "r",
      brief: "Refactor auth.",
      conventionPreset: "caveman",
      tools: ["graphify"],
      roster: [
        { agent: "codex", role: "reviewer" },
        { agent: "agy", role: "validator", instructions: "Check the migration." },
      ],
    });
  });

  afterEach(() => db.close());

  it("sends a teammate only its part of the lead's rules, and no empty or duplicated fields", () => {
    roomSetCharter(db, {
      room: "r",
      conventionPreset: "caveman,lead",
      roster: [
        { agent: "claude", role: "lead" },
        { agent: "codex", role: "reviewer" },
      ],
    });
    const lead = roomJoin(db, { room: "r", agent: "claude" }).briefing!;
    const mate = roomJoin(db, { room: "r", agent: "codex" }).briefing!;
    expect(lead.conventions).toContain("[CLOSED #n]");
    expect(mate.conventions).not.toContain("[CLOSED #n]");
    expect(mate.conventions).toContain("Only the lead");
    expect(mate.conventions!.length).toBeLessThan(lead.conventions!.length / 1.5);
    expect(mate).not.toHaveProperty("roster");
    expect(mate).not.toHaveProperty("proposal");
    expect(mate.teammates!.map((t) => t.agent)).toEqual(["claude"]);
  });

  it("gives a room opened under an older preset text the preset's current rules, and keeps hand-written ones", () => {
    const current = resolveConvention("caveman")!;
    db.prepare("UPDATE room_profiles SET conventions = ? WHERE room = 'r'").run(`${current.slice(0, 120)} (an older ending)`);
    expect(roomCharter(db, "r")!.conventions).toBe(current);
    roomSetCharter(db, { room: "r", conventions: "Write in haiku." });
    expect(roomCharter(db, "r")!.conventions).toBe("Write in haiku.");
  });

  it("expands a convention preset and a tool preset by name", () => {
    const charter = roomCharter(db, "r")!;
    expect(charter.conventionPreset).toBe("caveman");
    expect(charter.conventions).toMatch(/terse/i);
    expect(charter.tools[0]).toMatchObject({ name: "graphify" });
    expect(charter.tools[0].howToUse).toMatch(/graphify/);
  });

  it("rejects an unknown convention preset instead of silently storing it", () => {
    expect(() => roomSetCharter(db, { room: "r", conventionPreset: "nope" })).toThrow(
      /Unknown convention preset/
    );
  });

  it("gives each agent its own role and the teammates it should expect", () => {
    const codex = roomBriefing(db, "r", "codex")!;
    expect(codex.you).toMatchObject({ agent: "codex", role: "reviewer" });
    expect(codex.teammates.map((t) => t.agent)).toEqual(["agy"]);

    const agy = roomBriefing(db, "r", "agy")!;
    expect(agy.you).toMatchObject({ role: "validator", instructions: "Check the migration." });
    expect(agy.teammates.map((t) => t.agent)).toEqual(["codex"]);
  });

  it("briefs an agent that is not on the roster, with no role", () => {
    const stranger = roomBriefing(db, "r", "someone-else")!;
    expect(stranger.you).toBeNull();
    expect(stranger.brief).toBe("Refactor auth.");
    expect(stranger.teammates.map((t) => t.agent)).toEqual(["codex", "agy"]);
  });

  it("mirrors the roster role onto the participant so room_who shows it", () => {
    roomJoin(db, { room: "r", agent: "codex" });
    roomJoin(db, { room: "r", agent: "agy" });
    const who = Object.fromEntries(roomWho(db, { room: "r" }).map((p) => [p.agent, p.role]));
    expect(who.codex).toBe("reviewer");
    expect(who.agy).toBe("validator");
  });

  it("lets an explicit role win over the roster, without editing the charter", () => {
    roomJoin(db, { room: "r", agent: "codex", role: "pair" });
    expect(roomWho(db, { room: "r" }).find((p) => p.agent === "codex")?.role).toBe("pair");
    // The charter stays the source of truth and is untouched.
    expect(roomCharter(db, "r")!.roster.find((e) => e.agent === "codex")?.role).toBe("reviewer");
  });

  it("moves a participant's role when the roster moves it", () => {
    roomJoin(db, { room: "r", agent: "claude" });
    roomSetCharter(db, { room: "r", roster: [{ agent: "claude", role: "lead" }, { agent: "codex" }] });
    const roles = Object.fromEntries(roomWho(db, { room: "r" }).map((p) => [p.agent, p.role]));
    expect(roles.claude).toBe("lead");
  });

  it("delivers the briefing through room_join", () => {
    const result = roomJoin(db, { room: "r", agent: "codex" });
    expect(result.briefing?.you).toMatchObject({ role: "reviewer" });
  });

  it("returns no briefing for a room that has no charter", () => {
    roomJoin(db, { room: "bare", agent: "claude" });
    expect(roomCharter(db, "bare")).toBeNull();
    expect(roomJoin(db, { room: "bare", agent: "codex" }).briefing).toBeNull();
  });

  it("leaves untouched fields alone on partial update", () => {
    roomSetCharter(db, { room: "r", brief: "New brief." });
    const charter = roomCharter(db, "r")!;
    expect(charter.brief).toBe("New brief.");
    expect(charter.conventionPreset).toBe("caveman");
    expect(charter.roster).toHaveLength(2);
  });

  it("refuses a charter for a room that does not exist", () => {
    expect(() => roomSetCharter(db, { room: "ghost", brief: "x" })).toThrow(/does not exist/);
  });
});

describe("invite launcher", () => {
  it("builds a seed prompt naming the room, the agent and the wait loop", () => {
    const prompt = joinPrompt("refactor-auth", "codex");
    expect(prompt).toContain('"refactor-auth"');
    expect(prompt).toContain('"codex"');
    expect(prompt).toMatch(/room_join/);
    expect(prompt).toMatch(/room_wait/);
    expect(prompt).toMatch(/briefing/);
  });

  it("launches every harness interactively, so approval prompts still exist", () => {
    expect(Object.keys(LAUNCHERS).sort()).toEqual(["agy", "claude", "codex"]);
    // No -p / exec: a headless run resolves approvals on its own, and attaching
    // to it later would give the human nothing to answer.
    expect(LAUNCHERS.codex.args("P")).toEqual(["--approve-for-me", "P"]);
    expect(LAUNCHERS.claude.args("P")).toEqual(["P"]);
    expect(LAUNCHERS.agy.args("P")).toEqual(["--mode", "accept-edits", "-i", "P"]);
  });

  it("reports the command and session without spawning anything on a dry run", () => {
    const result = invite("r", "codex", { dryRun: true });
    expect(result.status).toBe("launched");
    expect(result.command).toMatch(/^codex /);
    expect(result.session).toMatch(/^airoom-r-codex-[0-9a-f]{10}$/);
    expect(result.attachWith).toBeUndefined();
  });

  it("fails cleanly for an unknown harness", () => {
    const result = invite("r", "nonexistent-agent", {});
    expect(result.status).toBe("failed");
    expect(result.error).toMatch(/No launcher/);
  });
});

describe("tool and convention presets", () => {
  it("declares the grill skills, rtk and ponytail as usage guidance", () => {
    for (const name of ["grill-me", "grill-with-docs", "rtk", "ponytail"]) {
      expect(resolveTool(name).purpose).toBeTruthy();
      expect(resolveTool(name).howToUse).toBeTruthy();
    }
  });

  it("combines convention presets in the order given", () => {
    const text = resolveConvention("caveman,ponytail")!;
    expect(text.indexOf("caveman")).toBeLessThan(text.indexOf("laziest"));
    expect(() => resolveConvention("caveman,nope")).toThrow(/Unknown convention preset "nope"/);
  });

  it("reports only the declared tools this machine lacks", () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "airoom-tools-"));
    try {
      fs.mkdirSync(path.join(home, ".agents", "skills", "grill-me"), { recursive: true });
      const missing = missingTools(["grill-me", "rtk", "graphify", "custom-tool"], {
        home,
        has: (bin) => bin === "graphify",
      });
      expect(missing.map((tool) => tool.name)).toEqual(["rtk"]);
      expect(missing[0].install).toMatch(/rtk init/);
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });
});
