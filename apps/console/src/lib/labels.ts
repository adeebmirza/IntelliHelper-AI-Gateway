import type { Capability, ProviderName } from "../types";

const CAPABILITY_LABELS: Record<Capability, string> = {
  "text.chat": "Chat",
  "text.completions": "Completions",
  "text.embeddings": "Embeddings",
  "text.count_tokens": "Count tokens",
  "image.generate": "Generate image",
  "image.edit": "Edit image",
  "video.generate": "Generate video",
  "vision.ocr": "OCR",
  "audio.transcribe": "Transcribe audio",
  "audio.speech": "Speech",
};

const PROVIDER_LABELS: Record<ProviderName, string> = {
  openai: "OpenAI",
  anthropic: "Anthropic",
  openai_compatible: "OpenAI-compatible API",
  anthropic_compatible: "Anthropic-compatible API",
  google_ai_studio: "Google AI Studio",
  vertex_ai: "Google Vertex AI",
  bedrock: "Amazon Bedrock",
  bedrock_mantle: "Amazon Bedrock Mantle",
};

export function capabilityLabel(value: string): string {
  return CAPABILITY_LABELS[value as Capability] ?? value;
}

export function providerLabel(value: string): string {
  return PROVIDER_LABELS[value as ProviderName] ?? value;
}

export function strategyLabel(value: string): string {
  if (value === "priority") {
    return "Try in order";
  }
  if (value === "weighted") {
    return "Split by weight";
  }
  return value;
}
