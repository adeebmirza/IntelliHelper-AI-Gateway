import { describe, expect, it } from "vitest";

import { illegalCallName, suggestedCallName } from "../src/lib/callName";

describe("suggestedCallName", () => {
  it("keeps a provider id that is already a call name", () => {
    expect(suggestedCallName("gemini-3.1-flash-lite")).toBe("gemini-3.1-flash-lite");
  });

  it("turns a slash into a space so the name can be published", () => {
    expect(suggestedCallName("deepseek-ai/DeepSeek-V4")).toBe("deepseek-ai DeepSeek-V4");
    expect(illegalCallName("deepseek-ai/DeepSeek-V4")).toBe(true);
    expect(illegalCallName(suggestedCallName("deepseek-ai/DeepSeek-V4"))).toBe(false);
  });

  it("replaces every reserved character, not only the first", () => {
    expect(suggestedCallName("a/b?c#d")).toBe("a b c d");
    expect(illegalCallName(suggestedCallName("a/b?c#d"))).toBe(false);
  });
});
