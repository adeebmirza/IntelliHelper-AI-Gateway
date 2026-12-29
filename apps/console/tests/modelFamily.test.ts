import { describe, expect, it } from "vitest";

import { modelFamily } from "../src/lib/modelFamily";

describe("model family", () => {
  it("reads the maker from the model id", () => {
    expect(modelFamily("claude-sonnet-4-5")).toBe("anthropic");
    expect(modelFamily("gemini-3.5-flash")).toBe("gemini");
    expect(modelFamily("nvidia/Nemotron-3-Ultra-550b-a55b")).toBe("nvidia");
    expect(modelFamily("deepseek-ai/DeepSeek-V4-Pro")).toBe("deepseek");
    expect(modelFamily("openai/gpt-oss-120b")).toBe("openai");
    expect(modelFamily("Qwen/Qwen3-30B")).toBe("qwen");
    expect(modelFamily("muse-spark-1.3")).toBe("meta");
  });
});
