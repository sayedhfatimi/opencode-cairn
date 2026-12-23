import { describe, expect, test } from "bun:test";
import {
  BACKGROUND_RESULT_RE,
  classifyOpenCodeSyntheticTurn,
  isOpenCodeBackgroundResultMessage,
} from "../src/opencode-messages.js";
import { userMsg } from "./helpers.js";

/** The 0.8.3 pattern, kept only to check the new one accepts exactly the same texts. */
const LEGACY_BACKGROUND_RESULT_RE =
  /^\s*(?:<background-result(?:\s[^>]*)?>[\s\S]*?<\/background-result>\s*)+$/i;

const block = (n: number) =>
  `<background-result id="bg-${n}">finding ${n}</background-result>`;

describe("<background-result> matching (R4-08)", () => {
  test("adjacent result blocks followed by other text are rejected in linear time", () => {
    const text = `${Array.from({ length: 40 }, (_, i) => block(i)).join("")}\nThanks, now continue.`;
    const started = performance.now();
    const matched = isOpenCodeBackgroundResultMessage(userMsg(text));
    const elapsedMs = performance.now() - started;
    expect(matched).toBe(false);
    expect(elapsedMs).toBeLessThan(50);
  });

  test("a large message of many blocks still classifies quickly", () => {
    const text = Array.from({ length: 5_000 }, (_, i) => block(i)).join("\n");
    const started = performance.now();
    const label = classifyOpenCodeSyntheticTurn({
      kind: "user_turn",
      turnId: "t-1",
      content: [{ kind: "text", text }],
      timestamp: 0,
    } as never);
    expect(performance.now() - started).toBeLessThan(50);
    expect(label).toEqual({ label: "background-result" });
  });

  test("accepts exactly the texts the 0.8.3 pattern accepted", () => {
    const samples = [
      block(1),
      `  ${block(1)}\n\n${block(2)}  \n`,
      "<BACKGROUND-RESULT>x</Background-Result>",
      "<background-result>quoted </background-result> inside</background-result>",
      `${block(1)} trailing text`,
      `leading text ${block(1)}`,
      "<background-result>unterminated",
      "<background-resultX>x</background-result>",
      '<background-result id="a>b">x</background-result>',
      "<background-result\n>x</background-result>",
      "",
      "   ",
      "plain human message",
      `${block(1)}${block(2)}<background-result>tail`,
    ];
    for (const text of samples) {
      expect([text, BACKGROUND_RESULT_RE.test(text)]).toEqual([
        text,
        LEGACY_BACKGROUND_RESULT_RE.test(text),
      ]);
    }
  });
});
