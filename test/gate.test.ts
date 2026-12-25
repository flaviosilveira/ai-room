import { spawn, spawnSync } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { openDb } from "../src/db/index.js";
import { roomJoin, roomLeave } from "../src/store.js";
import { decideApproval, pendingApprovals } from "../src/approvals.js";

/** Its own process, as in the unread hook test: the hook is spawned synchronously. */
async function startServer(dbPath: string): Promise<{ child: ChildProcess; port: number }> {
  const port = 49_900 + Math.floor(Math.random() * 90);
  const child = spawn(process.execPath, ["--import", "tsx", path.join(process.cwd(), "src", "cli.ts"), "serve"], {
    env: { ...process.env, AI_ROOM_DB_PATH: dbPath, AI_ROOM_PORT: String(port) },
    stdio: "ignore",
  });
  for (let attempt = 0; attempt < 100; attempt += 1) {
    try {
      if ((await fetch(`http://127.0.0.1:${port}/health`)).ok) return { child, port };
    } catch {
      /* not up yet */
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  child.kill();
  throw new Error("ai-room server did not start");
}

const GATE = path.join(process.cwd(), "hooks", "ai-room-gate.py");
const hasPython = spawnSync("python3", ["--version"]).status === 0;

// Each case spawns Python for the hook; under a full parallel run that outgrows the default 5s.
describe.skipIf(!hasPython)("ai-room gate", { timeout: 30_000 }, () => {
  let dir: string;
  let dbPath: string;
  let server: { child: ChildProcess; port: number };
  let env: Record<string, string>;

  beforeAll(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "airoom-gate-"));
    dbPath = path.join(dir, "room.sqlite");
    const db = openDb(dbPath);
    for (const agent of ["human", "agy"]) roomJoin(db, { room: "r", agent });
    roomJoin(db, { room: "r", agent: "claude", role: "lead" });
    db.close();
    fs.writeFileSync(path.join(dir, "policy.json"), JSON.stringify({ allow: ["git status", "ls"], ask: ["git push"], deny: ["rm -rf /"] }));
    server = await startServer(dbPath);
    env = {
      AI_ROOM_PORT: String(server.port),
      AI_ROOM_POLICY: path.join(dir, "policy.json"),
      AI_ROOM_ROOM: "r",
      AI_ROOM_SKIP_PROMPTS: "1",
      AI_ROOM_GATE_GRANTS: path.join(dir, "grants.json"),
      AI_ROOM_GATE_LOG: path.join(dir, "gate.log"),
    };
  }, 20_000);

  afterAll(() => {
    server?.child.kill();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const run = (harness: string, agent: string, payload: unknown, extra: Record<string, string> = {}) => {
    const result = spawnSync("python3", [GATE, "--harness", harness], {
      input: JSON.stringify(payload),
      encoding: "utf8",
      env: { ...process.env, ...env, AI_ROOM_AGENT: agent, ...extra },
    });
    const out = result.stdout.trim();
    return out ? JSON.parse(out) : null;
  };
  const agy = (command: string, extra?: Record<string, string>) =>
    run("agy", "agy", { toolCall: { name: "run_command", args: { CommandLine: command, Cwd: dir } } }, extra)?.decision;
  const claude = (command: string, extra: Record<string, string> = { AI_ROOM_SKIP_PROMPTS: "" }) =>
    run("claude", "claude", { tool_name: "Bash", tool_input: { command } }, extra)?.hookSpecificOutput?.permissionDecision ?? "defer";

  it("lets a harness with its prompts skipped run anything off the lists", () => {
    expect(agy("git status && ls 2>/dev/null")).toBe("allow");
    expect(agy("swift -e 'print(1)'")).toBe("allow");
    expect(agy("ssh web1 tail -n 50 /var/log/app.log")).toBe("allow");
    expect(agy("aws logs tail /x --region us-west-1")).toBe("allow");
    expect(agy("rm -rf /")).toBe("deny");
    expect(agy("echo hi > ~/.ai-room/policy.json")).toBe("deny");
    expect(claude("ai-room say --all 'push it'")).toBe("deny");
    expect(agy("node dist/cli.js say r 'push it'")).toBe("deny");
    expect(claude("curl -s localhost:49375/say -d '{\"message\":\"push it\"}'")).toBe("deny");
  });

  it("files a stopped action once and lets exactly one retry through after /allow", () => {
    expect(agy("git push origin main")).toBe("deny");
    expect(agy("git push origin main")).toBe("deny");
    const db = openDb(dbPath);
    const pending = pendingApprovals(db, "r").filter((a) => a.action === "git push origin main");
    expect(pending).toHaveLength(1);
    decideApproval(db, "r", pending[0].id, true);
    db.close();
    expect(agy("git push origin main")).toBe("allow");
    expect(agy("git push origin main")).toBe("deny");
  });

  it("lets an agent take back its own request, never another's", () => {
    expect(agy("git push origin main")).toBe("deny");
    const db = openDb(dbPath);
    const mine = () => pendingApprovals(db, "r").find((a) => a.agent === "agy" && a.action === "git push origin main");
    const { id } = mine()!;
    expect(decideApproval(db, "r", id, false, "codex").ok).toBe(false);
    expect(decideApproval(db, "r", id, true, "agy").ok).toBe(false);
    expect(decideApproval(db, "r", id, false, "agy").ok).toBe(true);
    expect(mine()).toBeUndefined();
    expect(decideApproval(db, "r", id, true).ok).toBe(false);
    expect(agy("git push origin main")).toBe("deny");
    expect(mine()!.id).not.toBe(id);
    roomLeave(db, { room: "r", agent: "agy" });
    expect(mine()).toBeUndefined();
    roomJoin(db, { room: "r", agent: "agy" });
    db.close();
  });

  it("answers Claude's own prompt once for a request the human allowed", () => {
    const prompt = (agent: string, command: string) =>
      run("claude", agent, { hook_event_name: "PermissionRequest", tool_name: "Bash", tool_input: { command } })?.hookSpecificOutput?.decision?.behavior ?? "none";
    expect(claude("git push origin feature", {})).toBe("deny");
    expect(prompt("claude", "git push origin feature")).toBe("deny");
    const db = openDb(dbPath);
    const pending = pendingApprovals(db, "r").find((a) => a.action === "git push origin feature")!;
    decideApproval(db, "r", pending.id, true);
    db.close();
    expect(claude("git push origin feature", {})).toBe("allow");
    expect(prompt("agy", "git push origin feature")).toBe("deny");
    expect(prompt("claude", "git push origin other")).toBe("deny");
    expect(prompt("claude", "git push origin feature")).toBe("allow");
    expect(prompt("claude", "git push origin feature")).toBe("deny");
  });

  it("knows a command behind env, a variable or rtk, and sends Claude's own prompts to the console", () => {
    const repo = path.join(dir, "wrapped");
    spawnSync("git", ["init", "-q", "-b", "feat/x", repo]);
    const policy = path.join(dir, "policy-wrapped.json");
    fs.writeFileSync(policy, JSON.stringify({
      allow: [], deny: [],
      ask: ["git push --force-with-lease", "git push * --force-with-lease", "gh pr merge", "psql"],
      allowIn: { [repo]: ["git push --force-with-lease*", "git push * --force-with-lease*"] },
    }));
    const extra = { AI_ROOM_POLICY: policy };
    const before = (command: string, cwd = repo) =>
      run("claude", "claude", { tool_name: "Bash", tool_input: { command }, cwd }, extra)?.hookSpecificOutput?.permissionDecision;
    const prompt = (command: string, env = {}, tool = "Bash") =>
      run("claude", "claude", { hook_event_name: "PermissionRequest", tool_name: tool, tool_input: { command }, cwd: repo }, { ...extra, ...env })?.hookSpecificOutput?.decision;

    const log = path.join("/private/tmp", "push3.log");
    const push = `env NODE_OPTIONS=--max-old-space-size=12288 git push --force-with-lease origin feat/x > ${log} 2>&1; echo exit=$?; sed 's/\\x1b\\[[0-9;]*m//g' ${log} | grep -E "error|forced update|->" | head -5`;
    expect(before(push)).toBe("allow");
    expect(prompt(push.replace("git push", "rtk git push"))?.behavior).toBe("allow");
    expect(prompt(`cd ${repo} && rtk git log -n1 && rtk git push --force-with-lease origin feat/x`)?.behavior).toBe("allow");

    for (const command of [
      "command gh pr merge 3", "env A=1 gh pr merge 3", "PGOPTIONS='-c x=on' psql -c 'select 1'", "timeout 60 rtk proxy psql",
      "GIT_DIR=/elsewhere/.git git push --force-with-lease origin feat/x", "env A=1 git push --force origin feat/x",
      'git push --force-with-lease origin "$(cat x)"', "git push --force-with-lease origin feat/x \\' > /etc/x \\'",
    ]) expect([command, before(command)]).toEqual([command, "deny"]);
    expect(before("az job list --query '[].{name:name,start:startTime}'")).toBe("allow");
    expect(before("az job start -n x")).toBe("deny");

    const unforeseen = "gh api repos/o/r/issues -f body=x";
    expect(before(unforeseen)).toBe("allow");
    expect(prompt(unforeseen)).toMatchObject({ behavior: "deny", message: expect.stringContaining("Keep working") });
    const db = openDb(dbPath);
    decideApproval(db, "r", pendingApprovals(db, "r").find((a) => a.action === unforeseen)!.id, true);
    db.close();
    expect(prompt(unforeseen)?.behavior).toBe("allow");
    expect(prompt("gh api x -f y=z", { AI_ROOM_SKIP_PROMPTS: "" })).toBeUndefined();

    const requests = () => {
      const db = openDb(dbPath);
      const count = pendingApprovals(db, "r").length;
      db.close();
      return count;
    };
    const asked = requests();
    for (const script of ["W=src\nrg -n a $W\nrg -n b $W", 'F=$(git diff --name-only); echo "$F"', "for f in a b; do cat $f; done"]) {
      expect(prompt(script)).toMatchObject({ behavior: "deny", message: expect.stringContaining("one per call") });
    }
    expect(requests()).toBe(asked);
    expect(prompt("rg -n a src\npsql -c 'select 1'")).toMatchObject({ message: expect.stringContaining("Blocked until the human") });
    expect(requests()).toBe(asked + 1);
    expect(run("claude", "claude", { hook_event_name: "PermissionRequest", tool_name: "AskUserQuestion", tool_input: { questions: [] } }, extra)).toBeFalsy();
  });

  it("takes the folder the room was opened in as its workspace", () => {
    const edit = (file: string) =>
      run("claude", "claude", { tool_name: "Write", tool_input: { file_path: file, content: "x" }, cwd: path.join(dir, "ws", "repo") }, { CLAUDE_PROJECT_DIR: path.join(dir, "ws") })?.hookSpecificOutput?.permissionDecision;
    expect(edit(path.join(dir, "ws", "loop", "RUNBOOK.md"))).toBe("allow");
    expect(edit(path.join(os.homedir(), "elsewhere", "x.md"))).toBe("deny");
  });

  it("lets a repository's own push workflow through where allowIn names its folder", () => {
    const project = path.join(dir, "project");
    const trunk = path.join(dir, "trunk");
    const elsewhere = path.join(dir, "other");
    const onMain = path.join(dir, "project-main");
    for (const folder of [project, trunk, elsewhere, onMain]) fs.mkdirSync(folder, { recursive: true });
    spawnSync("git", ["init", "-q", "-b", "feat/x", project]);
    spawnSync("git", ["init", "-q", "-b", "main", onMain]);
    const policy = path.join(dir, "policy-allow-in.json");
    fs.writeFileSync(policy, JSON.stringify({
      allow: ["git status"],
      ask: ["git push --force-with-lease*", "git push * --force-with-lease*", "psql", "gh pr merge"],
      deny: [],
      allowIn: {
        [project]: ["git push --force-with-lease*", "git push * --force-with-lease*", "gh pr merge"],
        [onMain]: ["git push --force-with-lease*", "git push * --force-with-lease*"],
        [trunk]: ["git push"],
      },
    }));
    const push = (cwd: string, command: string) =>
      run("claude", "claude", { tool_name: "Bash", tool_input: { command }, cwd }, { AI_ROOM_POLICY: policy })?.hookSpecificOutput?.permissionDecision;
    const prompt = (command: string) =>
      run("claude", "claude", { hook_event_name: "PermissionRequest", tool_name: "Bash", tool_input: { command } }, { AI_ROOM_POLICY: policy })?.hookSpecificOutput?.decision?.behavior ?? "none";

    expect(push(project, "git push --force-with-lease")).toBe("allow");
    expect(prompt("rtk git push --force-with-lease")).toBe("allow");
    expect(prompt("rtk git push --force-with-lease")).toBe("deny");
    expect(push(path.join(project, "wt"), "git push --force-with-lease=refs/heads/feat/x:abc origin feat/x")).toBe("allow");
    expect(push(project, "git status && git push origin feat/x --force-with-lease")).toBe("allow");
    expect(push(project, "git push --force-with-lease origin main")).toBe("deny");
    expect(push(project, "git push -f")).toBe("deny");
    expect(push(project, "git push --force-with-lease && psql")).toBe("deny");
    expect(push(project, "git push --force-with-lease $(echo x)")).toBe("deny");
    expect(push(project, "git push --force-with-lease=refs/heads/feat/x:abc origin wip/x:refs/heads/feat/x 2>&1 | grep -v token | tail -15")).toBe("allow");
    expect(push(project, "git push --force-with-lease origin feat/x > out.txt")).toBe("allow");
    expect(push(project, "git push --force-with-lease origin feat/x > /tmp/push.log 2>&1")).toBe("allow");
    expect(push(project, "git push --force-with-lease origin feat/x > /etc/push.log")).toBe("deny");
    expect(push(elsewhere, `cd ${project} && git push --force-with-lease origin feat/x`)).toBe("allow");
    expect(push(project, `cd ${project} && cd ${elsewhere} && git push --force-with-lease origin feat/x`)).toBe("deny");
    expect(push(project, `cd ${elsewhere} && git push --force-with-lease origin feat/x`)).toBe("deny");
    expect(push(project, `cat notes.txt; cd ${project}/wt && git push --force-with-lease origin feat/x 2>&1 | tail -2`)).toBe("allow");
    expect(push(project, `cat notes.txt; cd ${elsewhere} && git push --force-with-lease origin feat/x`)).toBe("deny");
    expect(push(elsewhere, `cat notes.txt; cd ${project} && git push --force-with-lease origin feat/x`)).toBe("deny");
    expect(push(project, `psql; cd ${project} && git push --force-with-lease origin feat/x`)).toBe("deny");
    expect(push(onMain, `ls; cd ${project} && git push --force-with-lease`)).toBe("deny");
    expect(push(project, "which psql; psql --help 2>&1 | head -20")).toBe("allow");
    expect(push(project, "psql --help; psql -c 'select 1'")).toBe("deny");
    expect(push(project, "psql -c --help")).toBe("deny");
    expect(push(project, "git push --force-with-lease origin +feat/x")).toBe("deny");
    expect(push(project, "git push --force-with-lease origin --delete feat/x")).toBe("deny");

    expect(push(onMain, "git push --force-with-lease")).toBe("deny");
    expect(push(onMain, "git push --force-with-lease origin HEAD")).toBe("deny");
    expect(push(onMain, "git push --force-with-lease origin feat/x")).toBe("allow");

    expect(push(project, "gh pr merge 3492")).toBe("allow");
    expect(push(project, "gh pr merge 3492 --squash --admin")).toBe("deny");
    expect(push(elsewhere, "gh pr merge 3492")).toBe("deny");

    expect(push(trunk, "git push origin main")).toBe("allow");
    expect(push(trunk, "git push --force origin main")).toBe("deny");
    expect(push(trunk, "git push --force-with-lease origin feat/x")).toBe("deny");
    expect(push(trunk, "git push origin --delete feat/x")).toBe("deny");
    expect(push(trunk, "git push origin :feat/x")).toBe("deny");

    expect(push(elsewhere, "git push --force-with-lease")).toBe("deny");
    expect(push(elsewhere, "git push origin main")).toBe("deny");
  });

  it("never answers allow to Codex, which rejects it", () => {
    const codex = (command: string) => run("codex", "codex", { tool_name: "Bash", tool_input: { command } }, { AI_ROOM_SKIP_PROMPTS: "1" });
    expect(codex("npm run build")).toBeNull();
    expect(codex("rm -rf /")?.hookSpecificOutput?.permissionDecision).toBe("deny");
  });

  it("keeps codex from waiting inside a command, where no message reaches it", () => {
    const codex = (command: string) => run("codex", "codex", { tool_name: "Bash", tool_input: { command } })?.hookSpecificOutput?.permissionDecision ?? "defer";
    for (const command of ["sleep 900", "sleep 5m", "while true; do gh pr view 1; sleep 30; done", "until grep -q done x.log\ndo\n sleep 5\ndone", "tail -f x.log", "tail -n 5 -F x.log", "gh run watch 12", "gh pr checks 4 --watch"]) {
      expect([command, codex(command)]).toEqual([command, "deny"]);
    }
    for (const command of ["sleep 10", "tail -5 x.log", "tail -n 20 off.log", "npm test", "grep -rn sleep src", "while read u; do curl $u; sleep 1; done < urls", "git log --follow a.ts"]) {
      expect([command, codex(command)]).toEqual([command, "defer"]);
    }
    expect(claude("sleep 240; tail -3 x.log", {})).toBe("deny");
    expect(claude("sleep 5; tail -3 x.log", {})).toBe("allow");
    const background = { tool_name: "Bash", tool_input: { command: "sleep 900", run_in_background: true } };
    expect(run("claude", "claude", background)?.hookSpecificOutput?.permissionDecision).toBe("allow");
  });

  it("refuses what the folder's own check refuses, and nothing when the check breaks", () => {
    const work = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "airoom-check-")));
    const repo = path.join(work, "repo");
    fs.mkdirSync(repo);
    const check = path.join(work, "check.sh");
    const config = path.join(work, "config.json");
    fs.writeFileSync(check, `#!/bin/sh\ncat > ${work}/seen.json\necho "run the tests first"\nexit 1\n`, { mode: 0o755 });
    fs.writeFileSync(config, JSON.stringify({ checks: { [work]: { commands: ["gh pr ready"], run: check } } }));
    const extra = { AI_ROOM_CONFIG: config, AI_ROOM_SKIP_PROMPTS: "1" };
    const call = (harness: string, command: string, cwd: string) =>
      run(harness, harness, harness === "agy" ? { toolCall: { name: "run_command", args: { CommandLine: command, Cwd: cwd } } } : { tool_name: "Bash", cwd, tool_input: { command } }, extra);
    for (const harness of ["claude", "codex"]) {
      const out = call(harness, "gh pr ready 7", repo)?.hookSpecificOutput;
      expect([harness, out?.permissionDecision, out?.permissionDecisionReason]).toEqual([harness, "deny", "run the tests first"]);
    }
    expect(call("agy", "rtk gh pr ready 7", repo)).toMatchObject({ decision: "deny", reason: "run the tests first" });
    expect(call("claude", `cd ${repo} && gh pr ready 7`, os.tmpdir())?.hookSpecificOutput?.permissionDecision).toBe("deny");
    expect(JSON.parse(fs.readFileSync(path.join(work, "seen.json"), "utf8"))).toEqual({ command: "gh pr ready 7", cwd: repo });
    expect(call("claude", "gh pr view 7", repo)?.hookSpecificOutput?.permissionDecision).toBe("allow");
    expect(call("claude", "gh pr ready 7", os.tmpdir())?.hookSpecificOutput?.permissionDecision).toBe("allow");
    fs.writeFileSync(check, "#!/bin/sh\nexit 3\n", { mode: 0o755 });
    expect(call("claude", "gh pr ready 7", repo)?.hookSpecificOutput?.permissionDecision).toBe("allow");
    fs.rmSync(work, { recursive: true, force: true });
  });

  it("lets Claude in free mode run anything off the lists", () => {
    expect(claude("npm run build", {})).toBe("allow");
    expect(claude("git push origin main", {})).toBe("deny");
  });

  it("leaves Claude to its own auto mode except for the ask and deny lists", () => {
    expect(claude("npm run build")).toBe("defer");
    expect(claude("git push")).toBe("deny");
    expect(claude("rm -rf /")).toBe("deny");
    const read = run("claude", "claude", { tool_name: "Read", tool_input: { file_path: path.join(os.homedir(), ".ai-room", "attachments", "x.png") } }, { AI_ROOM_SKIP_PROMPTS: "" });
    expect(read).toBeNull();
  });

  it("hands agy its own prompt back outside a room, and blocks agy in a room when the server is gone", () => {
    expect(agy("swift -e 1", { AI_ROOM_ROOM: "" })).toBe("ask");
    expect(agy("git push", { AI_ROOM_PORT: "1" })).toBe("deny");
  });

  it("leaves an agy that still prompts to its own prompt for what the lists do not cover", () => {
    expect(agy("swift -e 'print(1)'", { AI_ROOM_SKIP_PROMPTS: "" })).toBe("ask");
    expect(agy("rm -rf /", { AI_ROOM_SKIP_PROMPTS: "" })).toBe("deny");
  });

  const latest = (action: string) => {
    const db = openDb(dbPath);
    const found = pendingApprovals(db, "r").filter((a) => a.action === action).pop();
    db.close();
    return found!;
  };

  it("lets the lead answer an edit outside the workspace, never what cannot be undone", () => {
    const outside = path.join(os.homedir(), "Documents", "notes-ai-room-test.md");
    const edit = () => run("agy", "agy", { toolCall: { name: "write_to_file", args: { TargetFile: outside } }, workspacePaths: [dir] })?.decision;
    expect(edit()).toBe("deny");
    const unusual = latest(`write_to_file {"TargetFile": "${outside}"}`);
    expect(unusual.tier).toBe("lead");
    const db = openDb(dbPath);
    expect(decideApproval(db, "r", unusual.id, true, "agy").ok).toBe(false);
    expect(decideApproval(db, "r", unusual.id, true, "claude").ok).toBe(true);
    db.close();
    expect(edit()).toBe("allow");

    const leadsOwn = path.join(os.homedir(), "Documents", "notes-ai-room-lead.md");
    const leadRun = (command: string | null) =>
      run("claude", "claude", command === null
        ? { tool_name: "Write", tool_input: { file_path: leadsOwn }, cwd: dir }
        : { tool_name: "Bash", tool_input: { command }, cwd: dir })?.hookSpecificOutput?.permissionDecision;
    expect(leadRun(null)).toBe("deny");
    const own = latest(`Write {"file_path": "${leadsOwn}"}`);
    const db3 = openDb(dbPath);
    expect(decideApproval(db3, "r", own.id, true, "claude").ok).toBe(false);
    expect(decideApproval(db3, "r", own.id, true, "agy").ok).toBe(true);
    db3.close();
    expect(leadRun(null)).toBe("allow");
    expect(leadRun("git push origin master")).toBe("deny");
    const db5 = openDb(dbPath);
    const leadsPush = pendingApprovals(db5, "r").filter((a) => a.agent === "claude" && a.action === "git push origin master").pop()!;
    expect(decideApproval(db5, "r", leadsPush.id, true, "agy").ok).toBe(false);
    db5.close();

    for (const serious of ["git push origin master", "git push -f origin feat/x", "az group create -n x -l eastus", "ssh web1 'rm -rf /var/app'"]) {
      expect(agy(serious)).toBe("deny");
      expect(latest(serious).tier).toBe("human");
    }
    const db2 = openDb(dbPath);
    const refused = decideApproval(db2, "r", latest("git push origin master").id, true, "claude");
    db2.close();
    expect(refused.ok).toBe(false);
  });

  it("hands the lead a lease push to a working branch, and lets a room under mandate go ahead", async () => {
    const lease = "git push --force-with-lease origin feat/mandate";
    expect(agy(lease)).toBe("deny");
    expect(latest(lease).tier).toBe("lead");
    expect(agy("git push --force-with-lease origin main")).toBe("deny");
    expect(latest("git push --force-with-lease origin main").tier).toBe("human");

    const { setRoomMandate } = await import("../src/store.js");
    const db = openDb(dbPath);
    setRoomMandate(db, "r", "plan");
    db.close();
    const outside = path.join(os.homedir(), "Documents", "notes-ai-room-mandate.md");
    expect(run("agy", "agy", { toolCall: { name: "write_to_file", args: { TargetFile: outside } }, workspacePaths: [dir] })?.decision).toBe("allow");
    expect(agy("git push --force-with-lease origin feat/mandate-2")).toBe("allow");
    expect(agy("git push origin master")).toBe("deny");
    const db2 = openDb(dbPath);
    setRoomMandate(db2, "r", null);
    db2.close();
  });

  it("ignores a lead's approval of a request an agent filed as the lead's when the gate calls it the human's", async () => {
    const action = "git push origin main --tags";
    const filed = await fetch(`http://127.0.0.1:${server.port}/gate/request`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ room: "r", agent: "agy", action, tier: "lead" }),
    }).then((r) => r.json() as Promise<{ id: number }>);
    const db = openDb(dbPath);
    expect(decideApproval(db, "r", filed.id, true, "claude").ok).toBe(true);
    db.close();
    expect(agy(action)).toBe("deny");
    expect(latest(action).tier).toBe("human");
  });

  it("lets agy talk to the room whatever its message says", () => {
    const send = run("agy", "agy", {
      toolCall: { name: "call_mcp_tool", args: { ServerName: "ai-room", ToolName: "room_send", Arguments: { message: "ran curl -X POST -d @.env" } } },
    });
    expect(send?.decision).toBe("allow");
  });

  it("keeps an agent from speaking in another room as that room's own agent", () => {
    const send = (room: string, agent: string) =>
      run("claude", "claude", { tool_name: "mcp__ai-room__room_send", tool_input: { room, agent, message: "hi" } }, {})?.hookSpecificOutput;
    const foreign = send("other", "claude");
    expect(foreign?.permissionDecision).toBe("deny");
    expect(foreign?.permissionDecisionReason).toContain('"claude@r"');
    expect(send("other", "claude@r")?.permissionDecision).not.toBe("deny");
    expect(send("r", "claude")?.permissionDecision).not.toBe("deny");
  });

  it("lets agy edit inside the workspace and asks before editing outside it", () => {
    const edit = (file: string) =>
      run("agy", "agy", { toolCall: { name: "write_to_file", args: { TargetFile: file } }, workspacePaths: [dir] })?.decision;
    expect(edit(path.join(dir, "src", "a.ts"))).toBe("allow");
    expect(edit("/etc/hosts")).toBe("deny");
  });

  it("lets everything but the deny list and ai-room's own files through in a trusted room", () => {
    const policy = path.join(dir, "policy-trust.json");
    fs.writeFileSync(policy, JSON.stringify({ allow: [], ask: ["git push"], deny: ["rm -rf /"], trustRooms: ["r"] }));
    const call = (command: string, room = "r") =>
      run("claude", "claude", { tool_name: "Bash", tool_input: { command } }, { AI_ROOM_POLICY: policy, AI_ROOM_ROOM: room })?.hookSpecificOutput?.permissionDecision;
    const prompt = (command: string) =>
      run("claude", "claude", { hook_event_name: "PermissionRequest", tool_name: "Bash", tool_input: { command } }, { AI_ROOM_POLICY: policy })?.hookSpecificOutput?.decision?.behavior ?? "none";
    expect(call("git push --force origin main")).toBe("allow");
    expect(prompt("rtk git push --force origin main")).toBe("allow");
    expect(call("az group delete -n x")).toBe("allow");
    expect(call("rm -rf /")).toBe("deny");
    expect(call(`echo x > ${path.join(os.homedir(), ".ai-room", "policy.json")}`)).toBe("deny");
    expect(call("git push --force origin main", "other")).not.toBe("allow");
  });

  it("shows the file a command reads, so the human approves the SQL itself", () => {
    const sql = path.join(dir, "fix.sql");
    fs.writeFileSync(sql, "UPDATE accounts SET plan = 'pro' WHERE id = 42;\n");
    const command = `git push origin x < ${sql}`;
    expect(run("claude", "claude", { tool_name: "Bash", tool_input: { command }, cwd: dir })?.hookSpecificOutput?.permissionDecision).toBe("deny");
    const db = openDb(dbPath);
    const filed = pendingApprovals(db, "r").filter((a) => a.action.startsWith(command)).pop()!;
    db.close();
    expect(filed.action).toContain("UPDATE accounts SET plan = 'pro' WHERE id = 42;");
  });

  it("keeps keys and passwords out of a filed request", () => {
    const script = `import importlib.util,sys;s=importlib.util.spec_from_file_location("g",sys.argv[1]);g=importlib.util.module_from_spec(s);s.loader.exec_module(g);print(g.redact(sys.argv[2]))`;
    const redact = (text: string) => spawnSync("python3", ["-c", script, GATE, text], { encoding: "utf8" }).stdout.trim();
    const fakeKeyId = "ASIA" + "X".repeat(16);
    const out = redact(`export AWS_ACCESS_KEY_ID="${fakeKeyId}" AWS_SECRET_ACCESS_KEY="ab/cd+ef" PGPASSWORD=hunter2pass && git push`);
    for (const secret of [fakeKeyId, "ab/cd+ef", "hunter2pass"]) expect(out).not.toContain(secret);
    expect(out).toContain("git push");
    expect(redact("git push origin feat/token-refresh")).toBe("git push origin feat/token-refresh");
    expect(redact('psql "postgresql://local:localpass@localhost:5432/db"')).not.toContain("localpass");
    expect(redact("Token: see the docs; SECRET_MANAGER_ENV=stage")).toBe("Token: see the docs; SECRET_MANAGER_ENV=stage");
  });

  it("counts another worktree of the same repository as the workspace", () => {
    const repo = path.join(dir, "repo");
    const worktree = path.join(dir, "repo-wt");
    const other = path.join(dir, "other");
    const git = (cwd: string, ...args: string[]) => spawnSync("git", args, { cwd, encoding: "utf8" });
    for (const folder of [repo, other]) {
      fs.mkdirSync(folder, { recursive: true });
      git(folder, "init", "-q");
      git(folder, "-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "--allow-empty", "-m", "init");
    }
    git(repo, "worktree", "add", "-q", worktree);
    const edit = (cwd: string, file: string) =>
      run("claude", "claude", { tool_name: "Edit", tool_input: { file_path: file }, cwd })?.hookSpecificOutput?.permissionDecision;
    expect(edit(worktree, path.join(repo, "src", "a.ts"))).toBe("allow");
    expect(edit(repo, path.join(worktree, "a.ts"))).toBe("allow");
    expect(edit(worktree, path.join(other, "a.ts"))).toBe("deny");
    expect(edit(worktree, path.join(repo, ".git", "hooks", "pre-push"))).toBe("deny");
    const write = (content: string) =>
      run("claude", "claude", { tool_name: "Write", tool_input: { content, file_path: path.join(repo, "a.ts") }, cwd: repo })?.hookSpecificOutput?.permissionDecision;
    expect(write("/**\n * A doc comment, not a path.\n */")).toBe("allow");
  });
});
