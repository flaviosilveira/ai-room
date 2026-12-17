/** Ready-made ways to ask, sent from the console with /prompt. They cost nothing until used. */
interface Prompt {
  when: string;
  ask: string;
}

export const PROMPTS: Record<string, Prompt> = {
  perguntas: {
    when: "você sabe o que quer, mas o pedido ainda está vago",
    ask: "Não responda ainda. Entenda o que eu realmente quero resolver e me faça as 3 perguntas cujas respostas mais melhorariam a sua, todas numa mensagem só, marcada com [WAITS].",
  },
  critica: {
    when: "antes de investir numa ideia ou num plano",
    ask: "Não concorde comigo. Aponte as 5 maiores fraquezas, questione o que estou dando como certo, diga o que falta e o que pode fazer isso dar errado. Da pior para a menos grave, cada uma com o que resolveria.",
  },
  inverso: {
    when: "você sabe o resultado, mas não o caminho",
    ask: "Comece por este resultado e volte até hoje: passos, ferramentas, decisões e marcos necessários. Depois mostre o caminho mais curto a partir de onde estamos.",
  },
  especialista: {
    when: "quer saber se a abordagem está no nível de quem faz isso há anos",
    ask: "Avalie a abordagem atual como faria um dos melhores especialistas da área: onde iniciantes erram, o que gente experiente faz diferente e o que mudar primeiro aqui.",
  },
  decisao: {
    when: "está entre duas ou mais opções",
    ask: "Compare as opções numa tabela curta: minhas prioridades, riscos, do que cada uma abre mão e o efeito a longo prazo. Depois diga qual você escolheria e o que faria você mudar de ideia.",
  },
  oportunidades: {
    when: "procura ideias, sem tarefa definida",
    ask: "Encontre até 10 oportunidades que a maioria não vê aqui. Para cada uma: por que existe, quem pagaria ou ganharia com ela e o jeito mais barato de testar. Da melhor para a pior; poucas boas valem mais que dez fracas.",
  },
  aprender: {
    when: "quer dominar um assunto",
    ask: "Monte um jeito rápido de eu aprender isto: primeiro o que dá mais vantagem prática, exercícios curtos que me façam lembrar, quando revisar e um projeto real para praticar.",
  },
  sistema: {
    when: "quer transformar em rotina algo que hoje depende de lembrar",
    ask: "Desenhe um sistema repetível para isto, em vez de dicas: o que dispara, os passos, os pontos de checagem, como perceber que parou de funcionar e o número que mostra progresso. Automatize o que der.",
  },
  extrair: {
    when: "tem um texto, reunião ou documento longo e quer o que importa",
    ask: "Não faça só um resumo. Tire as ideias mais valiosas, as suposições escondidas, o que contraria o senso comum e o que posso aplicar já. Diga de que parte do material veio cada coisa.",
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
  const about = subject.trim() ? `\n\nAssunto: ${subject.trim()}` : "\n\nAssunto: o que estamos conversando nesta sala.";
  return `${to.trim() ? `${to.trim()} ` : ""}${PROMPTS[key].ask} Só responda, sem mudar nada.${about}`;
}
