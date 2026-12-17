import { expect, it } from "vitest";
import { pickPrompt, promptMenu, promptMessage, PROMPTS } from "../src/prompts.js";

it("picks by number or name and builds the message", () => {
  expect(promptMenu().split("\n")).toHaveLength(PROMPTS.length);
  const { prompt, subject } = pickPrompt("2 @codex @agy o plano\nda parte 3")!;
  expect(prompt.name).toBe("critique");
  expect(promptMessage(prompt, subject)).toMatch(/^@codex @agy Don't agree with me[\s\S]*Subject: o plano\nda parte 3\n/);
  expect(promptMessage(prompt, "")).toContain("what we are discussing");
  expect(pickPrompt("Extract")).toMatchObject({ prompt: { name: "extract" }, subject: "" });
  for (const unknown of ["", "0", "10", "nothing"]) expect(pickPrompt(unknown)).toBeNull();
});
