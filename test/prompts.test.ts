import { expect, it } from "vitest";
import { buildPrompt, listPrompts, PROMPTS } from "../src/prompts.js";

it("builds the message from a name, an agent and a subject", () => {
  expect(Object.keys(PROMPTS)).toHaveLength(9);
  expect(listPrompts()).toContain("extrair");
  const message = buildPrompt("Crítica @codex @agy o plano\nda parte 3")!;
  expect(message).toMatch(/^@codex @agy Não concorde comigo/);
  expect(message).toMatch(/Assunto: o plano\nda parte 3$/);
  expect(buildPrompt("decisão")).toContain("estamos conversando");
  expect(buildPrompt("ext notas.md")).toContain("Assunto: notas.md");
  for (const unknown of ["", "nada", "e x"]) expect(buildPrompt(unknown)).toBeNull();
});
