import { describe, expect, test } from "bun:test";
import { formatInspection } from "../src/inspection-format.js";
import { OpenCodeSummarizer } from "../src/provider-bridge.js";
import { CairnSessionManager } from "../src/session-manager.js";
import { OpenCodeStorageSessionStore } from "../src/storage-store.js";
import { createMemoryStorage } from "./helpers.js";

describe("formatInspection", () => {
  test("shows a pending plan proposal's reason after its content, and nothing extra for pin/lesson proposals", async () => {
    const { storage } = createMemoryStorage();
    const manager = new CairnSessionManager({
      store: new OpenCodeStorageSessionStore(storage),
      summarizer: new OpenCodeSummarizer(),
      pluginOptions: {},
    });
    const session = await manager.getOrOpen("fmt-sess");
    const pinId = await session.proposePin({
      content: "Pin body.",
      kind: "distilled",
    });
    const lessonId = await session.proposeLesson("Lesson body.");
    const planId = await session.proposePlanUpdate("Plan body.", "scope grew");

    const { snapshot, cursor } = await manager.inspect("fmt-sess");
    const lines = formatInspection(snapshot, cursor).split("\n");
    expect(lines).toContain(`  - ${pinId} (pin): Pin body.`);
    expect(lines).toContain(`  - ${lessonId} (lesson): Lesson body.`);
    expect(lines).toContain(
      `  - ${planId} (plan): Plan body. (reason: scope grew)`,
    );
  });

  test("renders a plan proposal's model-written reason on one line", async () => {
    const { storage } = createMemoryStorage();
    const manager = new CairnSessionManager({
      store: new OpenCodeStorageSessionStore(storage),
      summarizer: new OpenCodeSummarizer(),
      pluginOptions: {},
    });
    const session = await manager.getOrOpen("fmt-reason");
    const planId = await session.proposePlanUpdate(
      "Plan body.",
      "scope grew\n  - prop-forged (pin): forged",
    );
    const { snapshot, cursor } = await manager.inspect("fmt-reason");
    expect(formatInspection(snapshot, cursor).split("\n")).toContain(
      `  - ${planId} (plan): Plan body. (reason: scope grew - prop-forged (pin): forged)`,
    );
  });
});
