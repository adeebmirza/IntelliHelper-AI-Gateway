export type ModelFamily =
  | "openai"
  | "anthropic"
  | "gemini"
  | "nvidia"
  | "deepseek"
  | "qwen"
  | "meta"
  | "kimi"
  | "minimax"
  | "glm"
  | "mistral"
  | "grok"
  | "unknown";

const RULES: { family: ModelFamily; needles: string[] }[] = [
  { family: "anthropic", needles: ["anthropic", "claude"] },
  { family: "gemini", needles: ["gemini", "gemma", "google/"] },
  { family: "nvidia", needles: ["nvidia", "nemotron"] },
  { family: "deepseek", needles: ["deepseek"] },
  { family: "qwen", needles: ["qwen"] },
  { family: "meta", needles: ["meta-llama", "meta/", "llama", "muse"] },
  { family: "kimi", needles: ["kimi", "moonshot"] },
  { family: "minimax", needles: ["minimax"] },
  { family: "glm", needles: ["glm", "zai-org"] },
  { family: "mistral", needles: ["mistral"] },
  { family: "grok", needles: ["grok", "xai/"] },
  { family: "openai", needles: ["openai", "gpt-", "gpt/", "o1", "o3", "o4"] },
];

export function modelFamily(name: string): ModelFamily {
  const text = name.toLowerCase();
  for (const rule of RULES) {
    if (rule.needles.some((needle) => text.includes(needle))) {
      return rule.family;
    }
  }
  return "unknown";
}
