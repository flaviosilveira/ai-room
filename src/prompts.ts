/** Ready-made ways to ask, sent from the console with /prompt. They cost nothing until used. */
interface Prompt {
  when: string;
  ask: string;
}

export const PROMPTS: Record<string, Prompt> = {
  perguntas: {
    when: "você sabe o que quer, mas o pedido ainda está vago",
    ask: "Don't answer right away. Work out what I am really trying to solve, then ask me the 3 questions whose answers would improve your answer the most, all in one message marked [WAITS].",
  },
  critica: {
    when: "antes de investir numa ideia ou num plano",
    ask: "Don't agree with me. Find the 5 biggest weaknesses, challenge what I take for granted, point out what is missing and say what could make it fail. Worst first, each with what would fix it.",
  },
  inverso: {
    when: "você sabe o resultado, mas não o caminho",
    ask: "Start from this result and work backward: the steps, tools, decisions and milestones it needs, then the shortest path from where we are today.",
  },
  especialista: {
    when: "quer saber se a abordagem está no nível de quem faz isso há anos",
    ask: "Judge the current approach as one of the best experts in this field would: where beginners go wrong, what experienced people do differently, and what to change first here.",
  },
  decisao: {
    when: "está entre duas ou mais opções",
    ask: "Compare the options in a small table: my priorities, risks, what each one gives up and the long-term effect. Then say which one you would pick and what would change your mind.",
  },
  oportunidades: {
    when: "procura ideias, sem tarefa definida",
    ask: "Find up to 10 opportunities most people miss here. For each: why it exists, who would pay for it or gain from it, and the cheapest way to test it. Best first; fewer good ones beat ten weak ones.",
  },
  aprender: {
    when: "quer dominar um assunto",
    ask: "Build me a way to learn this fast: what gives the biggest practical advantage first, short exercises that make me recall it, when to review, and one real project to practice on.",
  },
  sistema: {
    when: "quer transformar em rotina algo que hoje depende de lembrar",
    ask: "Design a repeatable system for this instead of tips: what triggers it, the steps, the checkpoints, how we notice it stopped working and the number that shows progress. Automate what can be automated.",
  },
  extrair: {
    when: "tem um texto, reunião ou documento longo e quer o que importa",
    ask: "Don't just summarize. Pull out the most valuable ideas, the hidden assumptions, what goes against common sense and what I can apply right away. Say where in the material each one comes from.",
  },
};

const plain = (text: string) => text.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase();

export function listPrompts(): string {
  const width = Math.max(...Object.keys(PROMPTS).map((name) => name.length));
  return [
    ...Object.entries(PROMPTS).map(([name, { when }]) => `  ${name.padEnd(width)}  ${when}`),
    "  /prompt <nome> [@agente] [assunto ou arquivo] · sem assunto, vale para o que está em conversa",
  ].join("\n");
}

/** The message to send for what was typed after /prompt, or null when no prompt has that name. */
export function buildPrompt(typed: string): string | null {
  const [, name = "", to = "", subject = ""] = /^(\S+)\s*((?:@\S+\s*)*)([\s\S]*)$/.exec(typed.trim()) ?? [];
  const wanted = plain(name);
  const matches = wanted ? Object.keys(PROMPTS).filter((key) => key.startsWith(wanted)) : [];
  const key = matches.find((match) => match === wanted) ?? (matches.length === 1 ? matches[0] : undefined);
  if (!key) return null;
  const about = subject.trim() ? `\n\nAbout: ${subject.trim()}` : "\n\nAbout what we are discussing in this room.";
  return `${to.trim() ? `${to.trim()} ` : ""}${PROMPTS[key].ask} Only answer; change nothing.${about}\n\nAnswer in the language of my own words in this room, not of this ready-made text.`;
}
