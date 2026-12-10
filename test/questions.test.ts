import { describe, expect, it } from "vitest";
import { openDb } from "../src/db/index.js";
import { expireQuestions, openQuestions, roomHistory, roomJoin, roomSend } from "../src/store.js";
import { tmuxConfig } from "../src/session.js";

describe("questions for the human", () => {
  it("keeps a [FOR YOU] open until the human answers it", () => {
    const db = openDb(":memory:");
    roomJoin(db, { room: "r", agent: "human" });
    roomJoin(db, { room: "r", agent: "claude", role: "lead" });
    const ask = (message: string) => roomSend(db, { room: "r", agent: "claude", message, to: ["human"] });
    const answer = (message: string) => roomSend(db, { room: "r", agent: "human", message, origin: "human" });

    ask("[FOR YOU #1] Deploy now? (a) yes (b) no");
    expect(openQuestions(db, "r").map((q) => q.n)).toEqual([1]);
    answer("/allow 3");
    expect(openQuestions(db, "r")).toHaveLength(1);
    answer("yes, go");
    expect(openQuestions(db, "r")).toEqual([]);

    ask("[FOR YOU #2] Which region?");
    ask("[FOR YOU #3] Keep the old table?");
    answer("we'll see");
    expect(openQuestions(db, "r").map((q) => q.n)).toEqual([2, 3]);
    answer("#3 b");
    expect(openQuestions(db, "r")).toMatchObject([{ n: 2, agent: "claude", text: "[FOR YOU #2] Which region?" }]);
    answer("us-east-1");
    expect(openQuestions(db, "r")).toEqual([]);
    db.close();
  });

  it("brings what the asker said since the human last spoke", () => {
    const db = openDb(":memory:");
    roomJoin(db, { room: "r", agent: "human" });
    roomJoin(db, { room: "r", agent: "claude", role: "lead" });
    roomJoin(db, { room: "r", agent: "codex" });
    roomSend(db, { room: "r", agent: "claude", message: "old news" });
    roomSend(db, { room: "r", agent: "human", message: "go on", origin: "human" });
    roomSend(db, { room: "r", agent: "claude", message: "Plan: (1) probe (2) query", to: ["codex"] });
    roomSend(db, { room: "r", agent: "codex", message: "agreed" });
    roomSend(db, { room: "r", agent: "claude", message: "[FOR YOU #1] Go with the plan above?", to: ["human"] });
    expect(openQuestions(db, "r")[0].context).toEqual(["Plan: (1) probe (2) query"]);
    db.close();
  });

  it("closes every #n in one answer, on the lead's [CLOSED #n], and after a day", () => {
    const db = openDb(":memory:");
    roomJoin(db, { room: "r", agent: "human" });
    roomJoin(db, { room: "r", agent: "claude", role: "lead" });
    const ask = (message: string) => roomSend(db, { room: "r", agent: "claude", message, to: ["human"] });
    const answer = (message: string) => roomSend(db, { room: "r", agent: "human", message, origin: "human" });

    ask("[FOR YOU #18] Who takes agy's part?");
    ask("[FOR YOU #20] Write to Azure?");
    ask("[FOR YOU #21] Smoke in dev?");
    answer("Approved #824: az pipelines list");
    expect(openQuestions(db, "r")).toHaveLength(3);
    answer("#18 agy is out, use another one #20 ok");
    expect(openQuestions(db, "r").map((q) => q.n)).toEqual([21]);
    ask("[FOR YOU #22] Bump Node?");
    ask("codex found it in the pipeline. [CLOSED #21]");
    expect(openQuestions(db, "r").map((q) => q.n)).toEqual([22]);
    expect(openQuestions(db, "r", Date.now() + 25 * 3_600_000)).toEqual([]);
    ask("[FOR YOU #23] Refund flow fixed. Send another refund to test it.");
    expect(openQuestions(db, "r").map((q) => q.n)).toEqual([22]);
    db.close();
  });

  it("binds prefix a to the questions modal, leaving C-a alone", () => {
    const config = tmuxConfig("ai-room", null, "x");
    expect(config).toContain(`bind-key a run-shell -b "ai-room _ask-open '#{session_name}' '#{client_name}'"`);
    expect(config).not.toMatch(/bind-key C-a /);
  });
});

describe("a question with its own deadline", () => {
  it("closes when the deadline passes and tells the asker to go ahead", () => {
    const db = openDb(":memory:");
    roomJoin(db, { room: "r", agent: "human" });
    roomJoin(db, { room: "r", agent: "claude", role: "lead" });
    roomSend(db, { room: "r", agent: "claude", message: "[FOR YOU #1] Rename the column? Recommendation: yes. If no answer in 2h, I go with it.", to: ["human"] });
    roomSend(db, { room: "r", agent: "claude", message: "[FOR YOU #2] Drop the old table?", to: ["human"] });
    expect(expireQuestions(db, Date.now() + 3_600_000)).toEqual([]);
    expect(expireQuestions(db, Date.now() + 3 * 3_600_000)).toEqual(["r"]);
    expect(openQuestions(db, "r").map((q) => q.n)).toEqual([2]);
    expect(roomHistory(db, { room: "r" }).at(-1)).toMatchObject({ agent: "ai-room", content: expect.stringContaining("[CLOSED #1]") });
    db.close();
  });
});

describe("files a message mentions", () => {
  it("offers the paths that exist, relative to the room", async () => {
    const { mentionedFiles } = await import("../src/console.js");
    const fs = await import("node:fs");
    const os = await import("node:os");
    const path = await import("node:path");
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "mentioned-"));
    fs.mkdirSync(path.join(root, "docs"));
    fs.writeFileSync(path.join(root, "docs", "plan.md"), "");
    fs.writeFileSync(path.join(root, "README.md"), "");
    const text = "Plan in `docs/plan.md` (see README.md, docs/plan.md:12); not in src/missing.ts, nor e.g. or 1.5.";
    expect(mentionedFiles(text, root)).toEqual([path.join(root, "docs", "plan.md"), path.join(root, "README.md")]);
    fs.rmSync(root, { recursive: true });
  });
});

describe("links a message mentions", () => {
  it("lists each link once, without the punctuation around it", async () => {
    const { linksIn } = await import("../src/console.js");
    const text = "PR (https://github.com/o/r/pull/12), CI at https://github.com/o/r/actions/runs/9. Again https://github.com/o/r/pull/12.";
    expect(linksIn(text)).toEqual(["https://github.com/o/r/pull/12", "https://github.com/o/r/actions/runs/9"]);
  });
});
