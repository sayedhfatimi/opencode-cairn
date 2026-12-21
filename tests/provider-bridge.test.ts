import { describe, expect, test } from "bun:test";
import { OpenCodeProviderAdapter } from "../src/index.js";

describe("OpenCodeProviderAdapter options", () => {
  test("reads inherited properties and getters like a plain options object", () => {
    const inherited = new OpenCodeProviderAdapter(
      Object.create({ modelId: "openai/gpt-4o", maxContextWindow: 1_000 }),
    );
    expect(inherited.modelId).toBe("openai/gpt-4o");
    expect(inherited.capabilities).toEqual({
      maxContextWindow: 1_000,
      cacheTTLMs: 300_000,
      supportsExplicitCacheBreakpoints: true,
      cacheWriteToReadRatio: 2,
    });

    class GetterOptions {
      get modelId() {
        return "anthropic/claude-sonnet-5";
      }
      get cacheTTLMs() {
        return 60_000;
      }
    }
    const viaGetters = new OpenCodeProviderAdapter(new GetterOptions());
    expect(viaGetters.id).toBe("opencode");
    expect(Object.keys(viaGetters)).toEqual(["id", "modelId", "capabilities"]);
    expect(viaGetters.capabilities.cacheTTLMs).toBe(60_000);
    expect(viaGetters.capabilities.cacheWriteToReadRatio).toBe(25);
  });
});
