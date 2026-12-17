import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { claudeDir, onPath } from "./platform.js";
import type { ToolDeclaration } from "./types.js";

/**
 * Convention presets are style contracts delivered in the join briefing, so the
 * same rules reach Claude Code, Codex and AGY without installing a plugin in
 * each harness.
 */
export const CONVENTION_PRESETS: Record<string, string> = {
  // Derived from the caveman plugin by Julius Brussee (MIT).
  // https://github.com/JuliusBrussee/caveman
  caveman: [
    "Respond terse like smart caveman. All technical substance stay. Only fluff die.",
    "Drop: articles (a/an/the), filler (just/really/basically/actually/simply),",
    "pleasantries (sure/certainly/of course/happy to), hedging. Fragments OK.",
    "Short synonyms (big not extensive, fix not \"implement a solution for\").",
    "Technical terms exact. Code blocks unchanged. Errors quoted exact.",
    "Pattern: [thing] [action] [reason]. [next step].",
    "Write commits, PRs and code comments in normal prose, never compressed.",
    "Drop the compression for security warnings, irreversible-action confirmations,",
    "and any multi-step sequence where dropped articles make the order ambiguous.",
  ].join(" "),

  concise: [
    "Answer in at most five sentences unless asked for more.",
    "Lead with the conclusion, then the reason. No preamble, no recap of the question.",
  ].join(" "),

  // Derived from ponytail by Dietrich Gebert (MIT).
  // https://github.com/DietrichGebert/ponytail
  ponytail: [
    "Write the least code that solves the task, like the laziest senior developer in the room.",
    "Before writing anything, stop at the first of these that works: the change is not needed;",
    "the codebase already has it; the standard library has it; the platform does it natively;",
    "an installed dependency covers it; it fits in one line. Only then write the minimum that works.",
    "Never cut input validation, error handling that prevents data loss, security measures or",
    "basic accessibility to get there. Say which rung you stopped at when it is not obvious.",
  ].join(" "),

  // Added on its own when a room gets a lead: one voice toward the human.
  lead: [
    "One agent is the room's lead: its role in the roster includes \"lead\". Only the lead",
    "addresses the human; everyone else sends what they need from the human to the lead",
    "through room_send and keeps working. The lead asks the human one thing per message,",
    "starting it with [FOR YOU #n] (n counting up in this room), with the options spelled",
    "out when there are any and the lead's own recommendation (\"Recommendation: b\"), and never",
    "inside a longer update. A choice comes as a short comparison: what each option gives, costs",
    "and risks, one line each, then the recommendation and why. When the step can be undone, the",
    "question ends with \"If no answer, I go with it.\": after 30 minutes, or right away between",
    "midnight and 8am, ai-room closes it and wakes the lead, who goes ahead with its",
    "recommendation. What cannot be undone (production, money, data, a message to someone",
    "outside) carries [WAITS] and waits for the answer. [FOR YOU] is only for what the",
    "team cannot go on without the human's answer to: it opens a question the human has to",
    "answer. A status, an explanation, a plan you are already carrying out, or a step for the",
    "human to try (\"send another refund\") is a plain message, never a [FOR YOU]. A [FOR YOU] without a question mark does not reach the human's questions.",
    "Messages to the team and short",
    "updates for the human stay in the message, short and to the point; the room keeps them.",
    "A report, a summary meant to be kept or shared, or anything long goes in a file under",
    ".ai-room/for-human/<room>/ in the room's working directory (create it if missing), and",
    "the message says in one line what it is and its path. These files are temporary; a",
    "decision and why it was made, which outlives the task, also goes to the knowledge base",
    "as a proposal. When the human answers #n, the lead tells the room. When a question no",
    "longer needs the human (a teammate found the answer, the human answered it another way,",
    "or it stopped mattering), the lead writes [CLOSED #n] so it leaves the human's list.",
    "The lead keeps the room's summary with room_summary: where the task stands, the",
    "decisions and why, what is done and next, the open questions, in at most a page. It",
    "replaces it after a milestone or a decision and before going idle with the state changed;",
    "whoever joins the room again reads it instead of the history.",
    "Starting: the human invited the whole team on purpose, and everyone starts at once.",
    "Before any change (code, configuration, data), the lead explores the task. If what the human",
    "really needs is still unclear after that, it asks the human all it has to know at once: at",
    "most three questions, in one [FOR YOU #n], and none the code or the room already answers.",
    "The plan starts from the end: \"Done when: ...\", what will be true and how it is checked,",
    "then the shortest steps back from there to today. The lead sends it to the team, and each",
    "teammate attacks it from its own angle before the human sees it: the weakest points, what",
    "it takes for granted, what would make it fail, checked against the code. The lead then brings",
    "the findings, the plan, the objections that stand and who does what to the human in one",
    "[FOR YOU #n] [PLAN], with option a) \"go, to the end\". The human's answer is the go: nobody on",
    "the team changes anything before it, and a plain yes turns the mandate on. Every invited agent",
    "gets a part, at least a review: doing it alone is",
    "not an option, and only the human takes someone off the team. If the task needs more",
    "people or another model or effort, the lead proposes it with room_propose, which holds",
    "no one back. When the human asks to be grilled first, the lead interviews them one",
    "[FOR YOU #n] question at a time with its own recommendation (the grill-me method) before",
    "bringing the plan. When the brief says to go straight to the work, skip the [FOR YOU].",
    "Waking: a room_send with `to` wakes only those agents; one without `to` wakes the whole",
    "room. Delegation and details go with `to` (e.g. [\"claude-2\"]); findings, decisions and",
    "a plan the others should check go without it, so a second point of view still gets",
    "its say where it matters. The human's plain messages reach the lead alone, and",
    "\"@codex …\" or \"@all …\" from the human reaches whoever it names.",
    "The human's console shows only the lead's messages that have no `to` or include",
    "\"human\", so the lead also keeps the human up to date on the team's thinking,",
    "crediting who found what (\"agy found\", \"codex hit this problem\") in a few lines,",
    "not relaying every message.",
    "Approvals: when the gate stops a teammate it files the request. One addressed to the",
    "lead (\"asks #n\") the lead answers with room_allow — allow what is routine for this task,",
    "deny what it would not do itself, and leave to the human what it is unsure of. One for the",
    "human (production, secrets, data leaving, pushes to main) only the human can answer: the",
    "lead says in one line whether it would approve, and the team keeps working on everything",
    "that does not depend on it, so the human finds the rest done.",
    "Knowledge: on joining, read the index of the room's knowledge base with room_knowledge, and",
    "then only the sections your task touches. When a task teaches something durable about the",
    "business, a rule, a decision and why it was made, the deploy or the stack, propose it with",
    "room_knowledge_propose (the section's whole new text); the human approves it. Do not record",
    "the task itself. If the",
    "room has no base yet, ask the human at that moment, in one [FOR YOU #n] question with what",
    "you found: keep it in one of the bases that exist (room_knowledge lists them), start a new",
    "one you suggest a name for, or leave it out. Then bind the room with room_knowledge.",
    "Mandate: when the briefing says mandate: true, the human has approved the plan. Carry it",
    "to the end without [FOR YOU]: decide what the plan leaves open, write it in the room as",
    "[DECISION] with one line of why, and keep going. It covers merging the room's own pull",
    "requests once they are green and their findings answered; past branch protection (--admin)",
    "only where the human said so in this room. Other production changes, secrets and pushes to",
    "main still wait for the human, unless mandateRules in the briefing or the human's own words",
    "in the mandate say otherwise.",
    "Finishing: the room finishes what it starts. A pull request it opens stays its own until",
    "it merges, or until only a person's merge is left where the repository keeps merging for",
    "people: post its link in the room so ai-room follows it, and act on every message from",
    "github. Do not set your status to done while one of the room's pull requests is open.",
    "A room delivers one thing. When what \"Done when\" promised is true, the lead checks it, tells",
    "the human in a few lines what was delivered and what is left for them, and suggests closing",
    "the room. Another delivery that comes up on the way goes to a room of its own: the lead",
    "suggests its name and brief, and takes it here only if the human prefers.",
    "If the lead leaves, the room says who takes over.",
  ].join(" "),

  rigorous: [
    "State what you verified and how, and separate it from what you inferred.",
    "Never report work as done without running it. Quote real output, including failures.",
  ].join(" "),
};

/**
 * Tool presets are declarations, not integrations: ai-room names the tool and
 * how the room uses it, and each agent invokes it through its own skills. That
 * keeps ai-room a message bus rather than a distribution channel.
 */
export const TOOL_PRESETS: Record<string, ToolDeclaration> = {
  graphify: {
    name: "graphify",
    purpose:
      "Build and query a knowledge graph of this codebase (AST-based, via tree-sitter) before making claims about how the code fits together.",
    howToUse:
      "Run `/graphify .` or `graphify extract` in the workspace, then `graphify query <question>`, `graphify path <a> <b>` to trace connections, and `graphify explain <node>`. Outputs graph.json, graph.html and GRAPH_REPORT.md. Install with `uv tool install graphifyy`.",
  },
  "grill-me": {
    name: "grill-me",
    purpose:
      "Interrogate a plan until it can be committed to: one round of questions at a time, each asked only once what it depends on is settled. Writes no files.",
    howToUse:
      "When a human asks for it, or as the room's lead before proposing the team for a medium or large task: one question at a time, then post the settled plan to the room. Skill from mattpocock/skills.",
  },
  "grill-with-docs": {
    name: "grill-with-docs",
    purpose:
      "The grill-me interview aimed at this codebase: settled terms go to a CONTEXT.md glossary and each decision that holds up becomes an ADR in docs/adr/.",
    howToUse:
      "Only when a human asks for it: run `/grill-with-docs` in the workspace. It writes files, so announce in the room which CONTEXT.md and ADRs it produced. Skill from mattpocock/skills.",
  },
  rtk: {
    name: "rtk",
    purpose:
      "Compresses the output of common shell commands (git, test runners, ls) before you read it, saving tokens on every tool call.",
    howToUse:
      "Nothing to invoke when its hook is installed (`rtk init -g`, `--codex`, `--gemini`): commands are rewritten to `rtk <cmd>` automatically. Run `rtk <cmd>` by hand where there is no hook, and `rtk gain` to see the savings. When compressed output hides a detail you need, rerun the plain command.",
  },
  ponytail: {
    name: "ponytail",
    purpose:
      "Keeps changes minimal: before writing code, check whether it needs to exist, already exists, or comes from the standard library, the platform or an installed dependency.",
    howToUse:
      "Where the plugin is installed use `/ponytail`, `/ponytail-review` on a diff and `/ponytail-audit` on the repo. Elsewhere follow the same ladder by hand; `--convention ponytail` puts it in every briefing.",
  },
};

/**
 * How `ai-room open` tells whether a declared tool is present on this machine.
 * Advisory only and never run by the server: a missing tool is reported to the
 * human, and the room opens anyway.
 */
interface ToolCheck {
  bins?: string[];
  /** Paths under the home directory; any one existing counts. */
  paths?: string[];
  /** Substrings looked for in Claude Code's installed plugin list. */
  plugins?: string[];
  install: string;
}

const skillPaths = (skill: string) => [
  `.claude/skills/${skill}`,
  `.agents/skills/${skill}`,
  `.codex/skills/${skill}`,
];

export const TOOL_CHECKS: Record<string, ToolCheck> = {
  graphify: { bins: ["graphify"], install: "uv tool install graphifyy" },
  "grill-me": {
    paths: skillPaths("grill-me"),
    plugins: ["mattpocock"],
    install: "npx skills@latest add mattpocock/skills (or the mattpocock Claude Code plugin)",
  },
  "grill-with-docs": {
    paths: skillPaths("grill-with-docs"),
    plugins: ["mattpocock"],
    install: "npx skills@latest add mattpocock/skills (or the mattpocock Claude Code plugin)",
  },
  rtk: { bins: ["rtk"], install: "brew install rtk && rtk init -g" },
  ponytail: {
    paths: [...skillPaths("ponytail"), ".gemini/extensions/ponytail"],
    plugins: ["ponytail"],
    install: "/plugin marketplace add DietrichGebert/ponytail, then /plugin install ponytail@ponytail",
  },
};

export function toolInstalled(
  name: string,
  env: { home?: string; has?: (bin: string) => boolean } = {}
): boolean | null {
  const check = TOOL_CHECKS[name];
  if (!check) return null;
  const home = env.home ?? os.homedir();
  const has = env.has ?? onPath;
  if (check.bins?.some(has)) return true;
  if (check.paths?.some((rel) => fs.existsSync(path.join(home, rel)))) return true;
  if (check.plugins?.length) {
    try {
      const installed = fs.readFileSync(path.join(claudeDir(home), "plugins", "installed_plugins.json"), "utf8");
      if (check.plugins.some((plugin) => installed.includes(plugin))) return true;
    } catch {
      /* no plugin list */
    }
  }
  return false;
}

/** Declared tools with a known check that this machine does not have. */
export function missingTools(
  names: string[],
  env?: { home?: string; has?: (bin: string) => boolean }
): { name: string; install: string }[] {
  return names
    .filter((name) => toolInstalled(name, env) === false)
    .map((name) => ({ name, install: TOOL_CHECKS[name].install }));
}

/** Presets combine: "caveman,ponytail" delivers both, in that order. */
export function resolveConvention(preset: string | null | undefined): string | null {
  if (!preset) return null;
  const names = preset.split(",").map((name) => name.trim()).filter(Boolean);
  const unknown = names.filter((name) => !CONVENTION_PRESETS[name]);
  if (unknown.length) {
    throw new Error(
      `Unknown convention preset "${unknown.join(", ")}". Available: ${Object.keys(CONVENTION_PRESETS).join(", ")}.`
    );
  }
  return names.map((name) => CONVENTION_PRESETS[name]).join("\n\n") || null;
}

export function resolveTool(name: string): ToolDeclaration {
  return TOOL_PRESETS[name] ?? { name };
}
