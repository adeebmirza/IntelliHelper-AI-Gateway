import type { Capability, ProviderName } from "../types";

export const CAPABILITY_LABELS: Record<Capability, string> = {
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
  "search.query": "Search",
};

export const PROVIDER_LABELS: Record<ProviderName, string> = {
  openai: "OpenAI",
  anthropic: "Anthropic",
  openai_compatible: "OpenAI-compatible API",
  anthropic_compatible: "Anthropic-compatible API",
  google_ai_studio: "Google AI Studio",
  vertex_ai: "Google Vertex AI",
  bedrock: "Amazon Bedrock",
  bedrock_mantle: "Amazon Bedrock Mantle",
  meta: "Meta API",
  openrouter: "OpenRouter",
  search: "Search",
};

export const STRATEGY_LABELS: Record<string, string> = {
  priority: "Try in order",
  weighted: "Split by weight",
};
