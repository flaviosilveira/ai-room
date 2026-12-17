import { expect, it } from "vitest";
import { buildPrompt, listPrompts, PROMPTS } from "../src/prompts.js";

it("builds the message from a name, an agent and a subject", () => {
  expect(Object.keys(PROMPTS)).toHaveLength(9);
  expect(listPrompts()).toContain("extrair");
  const message = buildPrompt("Crítica @codex @agy o plano\nda parte 3")!;
  expect(message).toMatch(/^@codex @agy Don't agree with me/);
  expect(message).toMatch(/About: o plano\nda parte 3\n/);
  expect(buildPrompt("decisão")).toContain("what we are discussing");
  expect(buildPrompt("ext notas.md")).toContain("About: notas.md");
  for (const unknown of ["", "nada", "e x"]) expect(buildPrompt(unknown)).toBeNull();
});
