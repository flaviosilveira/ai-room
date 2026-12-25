/** Ready-made ways to ask, picked from a menu in the console. They cost nothing until used. */
interface Prompt {
  name: string;
  /** The situation, in the human's words: nobody remembers what a name does. */
  when: string;
  gives: string;
  ask: string;
}

export const PROMPTS: readonly Prompt[] = [
  {
    name: "questions",
    when: "I'm not sure how to ask for this",
    gives: "asks you 3 questions first",
    ask: "Don't answer right away. Work out what I am really trying to solve, then ask me the 3 questions whose answers would improve your answer the most, all in one [FOR YOU #n] question with ifNoAnswer: \"wait\".",
  },
  {
    name: "critique",
    when: "I have an idea or a plan and want its problems",
    gives: "5 weaknesses, worst first, each with a fix",
    ask: "Don't agree with me. Find the 5 biggest weaknesses, challenge what I take for granted, point out what is missing and say what could make it fail. Worst first, each with what would fix it.",
  },
  {
    name: "path",
    when: "I know the result I want, not how to get there",
    gives: "the steps, worked back from the end",
    ask: "Start from this result and work backward: the steps, tools, decisions and milestones it needs, then the shortest path from where we are today.",
  },
  {
    name: "decide",
    when: "I'm torn between options",
    gives: "a comparison table and a pick",
    ask: "Compare the options in a small table: my priorities, risks, what each one gives up and the long-term effect. Then say which one you would pick and what would change your mind.",
  },
  {
    name: "expert",
    when: "I want to know if we are doing this well",
    gives: "what a top expert would change first",
    ask: "Judge the current approach as one of the best experts in this field would: where beginners go wrong, what experienced people do differently, and what to change first here.",
  },
  {
    name: "extract",
    when: "I have a long text or meeting and want what matters",
    gives: "key ideas, hidden assumptions, what to use now",
    ask: "Don't just summarize. Pull out the most valuable ideas, the hidden assumptions, what goes against common sense and what I can apply right away. Say where in the material each one comes from.",
  },
  {
    name: "routine",
    when: "I keep having to remember to do this",
    gives: "a system that runs by itself",
    ask: "Design a repeatable system for this instead of tips: what triggers it, the steps, the checkpoints, how we notice it stopped working and the number that shows progress. Automate what can be automated.",
  },
  {
    name: "ideas",
    when: "I'm looking for opportunities",
    gives: "up to 10, with who gains and how to test each",
    ask: "Find up to 10 opportunities most people miss here. For each: why it exists, who would pay for it or gain from it, and the cheapest way to test it. Best first; fewer good ones beat ten weak ones.",
  },
  {
    name: "learn",
    when: "I want to learn something fast",
    gives: "a study plan with practice",
    ask: "Build me a way to learn this fast: what gives the biggest practical advantage first, short exercises that make me recall it, when to review, and one real project to practice on.",
  },
];

export function promptMenu(): string {
  const width = Math.max(...PROMPTS.map(({ when }) => when.length));
  return PROMPTS.map(({ when, gives }, i) => `  ${i + 1}  ${when.padEnd(width)}  → ${gives}`).join("\n");
}

/** By its number in the menu or by name; the rest of what was typed is the subject. */
export function pickPrompt(typed: string): { prompt: Prompt; subject: string } | null {
  const [, word = "", subject = ""] = /^(\S+)\s*([\s\S]*)$/.exec(typed.trim()) ?? [];
  const prompt = PROMPTS[Number(word) - 1] ?? PROMPTS.find(({ name }) => name === word.toLowerCase());
  return prompt ? { prompt, subject } : null;
}

/** A subject that starts with @agent goes to that agent instead of the lead. */
export function promptMessage(prompt: Prompt, typed: string): string {
  const [, to = "", subject = ""] = /^((?:@\S+\s*)*)([\s\S]*)$/.exec(typed.trim()) ?? [];
  return [
    `${to.trim() ? `${to.trim()} ` : ""}${prompt.ask} Only answer; change nothing.`,
    subject.trim() ? `Subject: ${subject.trim()}` : "Subject: what we are discussing in this room.",
    subject.trim() ? "Write the answer in the language the subject is written in." : "Write the answer in the language I have been using in this room.",
  ].join("\n\n");
}
