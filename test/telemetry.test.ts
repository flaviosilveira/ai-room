import { describe, expect, it } from "vitest";
import { openDb } from "../src/db/index.js";
import { roomJoin, roomSend } from "../src/store.js";
import { watchPr } from "../src/prwatch.js";
import { telemetry } from "../src/telemetry.js";

describe("telemetry", () => {
  it("counts merges, new red runs, approvals and questions per room", () => {
    const db = openDb(":memory:");
    for (const agent of ["human", "claude"]) roomJoin(db, { room: "r", agent });
    const github = (message: string) => roomSend(db, { room: "r", agent: "github", message, to: ["claude"] });
    github("o/r#1: CI failing: lint\nnext: CI failing: lint. Read the log (gh run view <run> --log-failed).");
    github("o/r#1: still waiting\nnext: CI failing: lint. Read the log (gh run view <run> --log-failed).");
    github("o/r#1 is MERGED; no longer watching it.");
    watchPr(db, { room: "r", agent: "claude", repo: "o/r", number: 2 });
    roomSend(db, { room: "r", agent: "claude", message: "[FOR YOU #1] Ship it?", to: ["human"] });
    db.prepare("INSERT INTO approvals (room, agent, action, tier, status, decided_by, created_at, decided_at) VALUES ('r', 'claude', 'x', 'lead', 'used', 'mandate', ?, ?)").run(Date.now(), Date.now());

    const t = telemetry(db, 86_400_000);
    expect(t.prs).toMatchObject({ open: 1, merged: 1, ciRed: 1 });
    expect(t.approvals).toMatchObject({ total: 1, byMandate: 1, byHuman: 0 });
    expect(t.questions.asked).toBe(1);
    expect(t.rooms).toMatchObject([{ room: "r", prsOpen: 1, prsMerged: 1 }]);
    db.close();
  });
});
