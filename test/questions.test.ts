import { describe, expect, it } from "vitest";
import { openDb } from "../src/db/index.js";
import { requestApproval } from "../src/approvals.js";
import { watchPr } from "../src/prwatch.js";
import { expireQuestions, overdueQuestions, openQuestions, questionNote, questionProblem, roomCharter, roomHistory, roomBriefing, roomSetCharter, setRoomMandate, typeMandate, roomJoin, roomSend, unquoted } from "../src/store.js";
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

describe("a question the lead can go ahead on", () => {
  const at = (hour: number, minute = 0) => new Date(2026, 11, 17, hour, minute).getTime();
  const setup = (asked: number) => {
    const db = openDb(":memory:");
    roomJoin(db, { room: "r", agent: "human" });
    roomJoin(db, { room: "r", agent: "claude", role: "lead" });
    const ask = (message: string) => roomSend(db, { room: "r", agent: "claude", message, to: ["human"] });
    ask("[FOR YOU #1] Rename the column? Recommendation: yes. If no answer, I go with it.");
    ask("[FOR YOU #2] Drop the old table? Recommendation: yes. [NEEDS YOUR OK]");
    ask("[FOR YOU #5] Asked before the tag changed? If no answer, I go with it. [WAITS]");
    ask("[FOR YOU #3] Recomendo a). Sigo? Se não responder, sigo com ela.");
    ask("[FOR YOU #4] [PLAN] Done when it ships. a) go, to the end. If no answer, I go with it?");
    db.prepare("UPDATE messages SET created_at = ?").run(asked);
    return db;
  };

  it("closes after 15 minutes by day and leaves the plan and what cannot be undone", () => {
    const db = setup(at(14));
    expect(expireQuestions(db, at(14, 14))).toEqual([]);
    expect(expireQuestions(db, at(14, 15))).toEqual(["r", "r"]);
    expect(openQuestions(db, "r", at(14, 16)).map((q) => q.n)).toEqual([2, 4, 5]);
    db.close();
  });

  it("keeps a question whose asker waits for the answer, day and night", () => {
    const db = setup(at(14));
    for (const [n, end] of ["If no answer, I wait.", "Sem resposta, eu aguardo.", "Se você não responder, espero."].entries()) {
      roomSend(db, { room: "r", agent: "claude", message: `[FOR YOU #${n + 6}] Approve the storage? ${end}`, to: ["human"] });
    }
    db.prepare("UPDATE messages SET created_at = ?").run(at(14));
    expireQuestions(db, at(14, 15));
    expect(openQuestions(db, "r", at(14, 16)).map((q) => q.n)).toEqual([2, 4, 5, 6, 7, 8]);
    expect(overdueQuestions(db, at(14, 14), at(14, 15)).map(({ question }) => question.n)).toEqual([2, 4, 5, 6, 7, 8]);
    db.prepare("UPDATE messages SET created_at = ?").run(at(3));
    expect(expireQuestions(db, at(3, 1))).toEqual([]);
    db.close();
  });

  it("goes ahead when the recommendation is itself to wait for someone", () => {
    const db = setup(at(14));
    roomSend(db, { room: "r", agent: "claude", message: "[FOR YOU #6] Mando DM ao revisor? If no answer, I go with it: espero ele ver a thread.", to: ["human"] });
    roomSend(db, { room: "r", agent: "claude", message: "[FOR YOU #7] Mando DM? [NEEDS YOUR OK] If no answer, I go with it: espero.", to: ["human"] });
    db.prepare("UPDATE messages SET created_at = ?").run(at(14));
    expireQuestions(db, at(14, 15));
    expect(openQuestions(db, "r", at(14, 16)).map((q) => q.n)).toEqual([2, 4, 5, 7]);
    db.close();
  });

  it("obeys the field and not the words", () => {
    const db = setup(at(14));
    const ask = (message: string, ifNoAnswer: "go" | "wait" | "plan") => {
      expect(questionProblem(message, ["human"], ifNoAnswer)).toBeNull();
      roomSend(db, { room: "r", agent: "claude", message, to: ["human"], ifNoAnswer });
    };
    ask("[FOR YOU #6] Message the reviewer? If no answer, I wait for them.", "go");
    ask("[FOR YOU #7] Deploy? If no answer, I go with it.", "wait");
    ask("[FOR YOU #8] Done when it ships. If no answer, I go with it.", "plan");
    db.prepare("UPDATE messages SET created_at = ?").run(at(14));
    expect(openQuestions(db, "r", at(14, 1)).find((q) => q.n === 6)).toMatchObject({ ifNoAnswer: "go", goesAt: at(14, 15) });
    expireQuestions(db, at(14, 15));
    expect(openQuestions(db, "r", at(14, 16)).map((q) => [q.n, q.ifNoAnswer])).toEqual([[2, "wait"], [4, "plan"], [5, "wait"], [7, "wait"], [8, "plan"]]);
    db.close();
  });

  it("refuses a field that contradicts the tag, or that is not on a question to the human", () => {
    expect(questionProblem("[FOR YOU #1] Deploy? [NEEDS YOUR OK]", ["human"], "go")).toContain("Keep the one you mean");
    expect(questionProblem("Deploy?", ["human"], "wait")).toContain("[FOR YOU #n]");
    expect(questionProblem("[FOR YOU #1] Deploy?", ["codex"], "wait")).toContain("only for a question to the human");
    expect(questionNote("[FOR YOU #1] Go? If no answer, I go with it.")).toContain('"go"');
    expect(questionNote("[FOR YOU #1] Go?", ["human"], "go")).toBeNull();
    expect(questionNote("All green.")).toBeNull();
  });

  it("reminds once about the ones only the human can answer", () => {
    const db = setup(at(14));
    expireQuestions(db, at(14, 15));
    const late = (since: number, now: number) => overdueQuestions(db, since, now).map(({ question }) => question.n);
    expect(late(at(14, 13), at(14, 14))).toEqual([]);
    expect(late(at(14, 14), at(14, 15))).toEqual([2, 4, 5]);
    expect(late(at(14, 15), at(14, 16))).toEqual([]);
    db.close();
  });

  it("closes at once at night, unless the human is around", () => {
    const db = setup(at(3));
    roomSend(db, { room: "r", agent: "human", origin: "human", message: "/who" });
    db.prepare("UPDATE messages SET created_at = ? WHERE agent = 'human'").run(at(2, 50));
    expect(expireQuestions(db, at(3, 1))).toEqual([]);
    db.prepare("UPDATE messages SET created_at = ? WHERE agent = 'human'").run(at(1));
    expect(expireQuestions(db, at(3, 1))).toEqual(["r", "r"]);
    db.close();
    const morning = setup(at(8));
    expect(expireQuestions(morning, at(8, 1))).toEqual([]);
    morning.close();
  });

  it("has to say what happens without an answer", () => {
    expect(questionProblem("[FOR YOU #1] Ship it? Recommendation: yes.")).toContain("ifNoAnswer");
    for (const ok of ["[FOR YOU #1] Ship it? [NEEDS YOUR OK]", "[FOR YOU #1] Ship it? Sem resposta, sigo.", "[FOR YOU #1] [PLAN] Go?", "Is it green?", "[CLOSED #1] ok?"]) {
      expect([ok, questionProblem(ok)]).toEqual([ok, null]);
    }
    expect(questionProblem("[FOR YOU #6] Two ways to post the fee. Recommendation: b")).toContain("asks nothing");
    expect(questionProblem("**[FOR YOU #6]** Recommendation: b [NEEDS YOUR OK]")).toContain("asks nothing");
    expect(questionProblem("Next: merge, deploy, production batches as [NEEDS YOUR OK].")).toContain("plain words");
    expect(questionProblem("[FOR YOU #7] Drop the table? [WAITS]")).toContain("ifNoAnswer");
    expect(questionProblem("[WAITS] is the old name", ["codex"])).toBeNull();
    expect(questionProblem("Correction to [FOR YOU #6]: the total is 664.04.")).toBeNull();
    expect(questionProblem("codex, what about [FOR YOU #1]?", ["codex"])).toBeNull();
  });
});

describe("a plain yes to the plan", () => {
  const mandateAfter = (answer: string, extra?: string) => {
    const db = openDb(":memory:");
    roomJoin(db, { room: "r", agent: "human" });
    roomJoin(db, { room: "r", agent: "claude", role: "lead" });
    roomSend(db, { room: "r", agent: "claude", message: "[FOR YOU #7] [PLAN] a) go, to the end b) change it. Go?", to: ["human"] });
    if (extra) roomSend(db, { room: "r", agent: "claude", message: extra, to: ["human"] });
    roomSend(db, { room: "r", agent: "human", origin: "human", message: answer });
    const on = roomCharter(db, "r")?.mandate ?? false;
    if (on) expect(roomHistory(db, { room: "r" }).at(-1)!.content).toContain("[MANDATE ON]");
    db.close();
    return on;
  };

  it("turns the mandate on", () => {
    for (const yes of ["#7 a", "#7 1", "sim, pode fazer", "ok", "Pode seguir", "#7: vamos", "#6 b\n#7 a"]) expect([yes, mandateAfter(yes)]).toEqual([yes, true]);
  });

  it("knows the plan by the field", () => {
    const db = openDb(":memory:");
    roomJoin(db, { room: "r", agent: "claude", role: "lead" });
    roomSend(db, { room: "r", agent: "claude", message: "[FOR YOU #1] a) go, to the end", to: ["human"], ifNoAnswer: "plan" });
    roomSend(db, { room: "r", agent: "human", origin: "human", message: "#1 a" });
    expect(roomCharter(db, "r")?.mandate).toBe(true);
    db.close();
  });

  it("does not when the yes has conditions, is not a yes, or is to something else", () => {
    for (const no of ["#7 b", "#7 a, mas sem mexer no banco", "ok?", "#8 a", "não", "apenas o passo 1", "adiciona um teste", "#7 a cor está errada", "pode explicar melhor", "vamos ver", "ok, como fica o PR3", "1 coisa só", "/mandate", "Approved #7: git push"]) {
      expect([no, mandateAfter(no)]).toEqual([no, false]);
    }
    expect(mandateAfter("sim", "[FOR YOU #8] Other one? [NEEDS YOUR OK]")).toBe(false);
  });

  it("is never an agent's to give, and ends with the next plan", () => {
    const db = openDb(":memory:");
    roomJoin(db, { room: "r", agent: "claude", role: "lead" });
    roomJoin(db, { room: "r", agent: "codex" });
    const plan = (n: number) => roomSend(db, { room: "r", agent: "claude", message: `[FOR YOU #${n}] [PLAN] Go?`, to: ["human"] });
    plan(1);
    roomSend(db, { room: "r", agent: "codex", message: "#1 a" });
    expect(roomCharter(db, "r")?.mandate ?? false).toBe(false);
    roomSend(db, { room: "r", agent: "human", origin: "human", message: "#1 a" });
    expect(roomCharter(db, "r")?.mandate).toBe(true);
    plan(2);
    expect(roomCharter(db, "r")?.mandate).toBe(false);
    db.close();
  });
});

describe("merging under a mandate", () => {
  const merge = "gh pr merge 12 --repo o/r --squash --match-head-commit 43ba6495";
  const answer = (mandate: "plan" | "typed" | null, action: string) => {
    const db = openDb(":memory:");
    roomJoin(db, { room: "r", agent: "human" });
    roomJoin(db, { room: "r", agent: "claude", role: "lead" });
    watchPr(db, { room: "r", agent: "claude", repo: "o/r", number: 12 });
    if (mandate === "typed") typeMandate(db, "r", true);
    else setRoomMandate(db, "r", mandate);
    const { status } = requestApproval(db, { room: "r", agent: "claude", action, tier: "human" });
    db.close();
    return status;
  };

  it("covers the room's own pull requests, and the break glass only when typed", () => {
    expect(answer(null, merge)).toBe("pending");
    expect(answer("plan", merge)).toBe("allowed");
    expect(answer("plan", `${merge} --admin`)).toBe("pending");
    expect(answer("typed", `rtk gh pr merge 12 --repo o/r --admin --squash 2>&1`)).toBe("allowed");
  });

  it("covers nothing else", () => {
    for (const action of [
      "gh pr merge 13 --repo o/r --squash", "gh pr merge 12 --repo o/other --squash", "gh pr merge 12 --squash",
      `${merge} && git push origin main`, `${merge} --body "$(cat x)"`, `${merge}\ngit push origin main`, "git push origin main", "db-rw x < y.sql",
    ]) expect([action, answer("typed", action)]).toEqual([action, "pending"]);
  });
});

describe("the human's standing words for a folder", () => {
  it("join every mandate there, and only there", async () => {
    const fs = await import("node:fs");
    const os = await import("node:os");
    const path = await import("node:path");
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "airoom-standing-"));
    const file = path.join(dir, "config.json");
    fs.writeFileSync(file, JSON.stringify({ defaults: { tools: ["rtk"] } }));
    process.env.AI_ROOM_CONFIG = file;
    try {
      const db = openDb(":memory:");
      for (const [room, cwd] of [["a", "/w/acme"], ["b", "/w/acme/app"], ["c", "/w/other"]]) {
        roomJoin(db, { room, agent: "human" });
        roomJoin(db, { room, agent: "claude", role: "lead" });
        roomSetCharter(db, { room, cwd });
      }
      const last = (room: string) => roomHistory(db, { room }).at(-1)?.content ?? "";
      const config = (mandate: object) => fs.writeFileSync(file, JSON.stringify({ defaults: { tools: ["rtk"] }, mandate }));
      config({ "/w/acme": "Deploy once merged." });
      for (const room of ["a", "b", "c"]) typeMandate(db, room, true);
      expect(last("a")).toContain("Deploy once merged.");
      expect(roomBriefing(db, "b", "claude")?.mandateRules).toBe("Deploy once merged.");
      expect(last("c")).not.toContain("Deploy");
      config({});
      typeMandate(db, "b", true);
      expect(last("b")).not.toContain("Deploy");
      db.close();
    } finally {
      delete process.env.AI_ROOM_CONFIG;
      fs.rmSync(dir, { recursive: true });
    }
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
    const { copyables } = await import("../src/console.js");
    expect(
      copyables("Rode `gh pr checks 12 --repo o/r` e veja https://x.io/a. Log em ~/dev/app/logs/out.txt, pasta /tmp/run.\n```bash\nnpm test\nnpm run build\n```\nok `a`")
    ).toEqual(["npm test\nnpm run build", "gh pr checks 12 --repo o/r", "https://x.io/a", "~/dev/app/logs/out.txt", "/tmp/run"]);
    expect(
      copyables("Merge `feat/x` into `stable`, pause with `QA_PAUSED`, answer /allow or /deny. PR https://github.com/o/r/pull/1 in /Users/me/dev/app")
    ).toEqual(["https://github.com/o/r/pull/1", "/Users/me/dev/app"]);
    const { copyLabel } = await import("../src/console.js");
    expect(copyLabel("https://github.com/acme/web-app/pull/1017")).toBe("web-app#1017");
    expect(copyLabel("/Users/me/dev/acme/web-app-nightly")).toBe("…/acme/web-app-nightly");
    expect(copyLabel("npm test\nnpm run build")).toBe("npm test (+1 lines)");
    expect(copyLabel("https://www.google.com")).toBe("google.com");
    const { linksIn } = await import("../src/console.js");
    const text = "PR (https://github.com/o/r/pull/12), CI at https://github.com/o/r/actions/runs/9. Again https://github.com/o/r/pull/12.";
    expect(linksIn(text)).toEqual(["https://github.com/o/r/pull/12", "https://github.com/o/r/actions/runs/9"]);
  });
});

describe("the bell of a question left waiting", () => {
  it("rings once when the reminder falls due, and never for one that goes ahead alone", async () => {
    const { bellDue } = await import("../src/console.js");
    const waiting = [{ remindAt: 1000 }];
    expect(bellDue(waiting, 900, 999)).toBe(false);
    expect(bellDue(waiting, 999, 1000)).toBe(true);
    expect(bellDue(waiting, 1000, 1100)).toBe(false);
    expect(bellDue([{ goesAt: 1000 } as { remindAt?: number }], 900, 1100)).toBe(false);
  });
});

describe("text to paste elsewhere", () => {
  it("loses the quote marks and lands in a code block", () => {
    expect(unquoted("Message for Ana:\n\n> Hi! See **Settings**.\n>\n> Thanks!\n\nTell me when it is sent.")).toBe(
      "Message for Ana:\n\n```\nHi! See *Settings*.\n\nThanks!\n```\n\nTell me when it is sent."
    );
  });

  it("leaves everything else as it was", () => {
    for (const text of ["a > b", ">5 minutes", "```\n> kept\n```", "**bold** stays", "run `x > y`"]) expect(unquoted(text)).toBe(text);
  });
});
