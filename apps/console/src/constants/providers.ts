export const providers = {
  header: {
    title: "Providers",
    description:
      "A provider is one upstream API account. Add it here, then add the models that account can serve.",
  },
  addProvider: "Add provider",
  empty: "No providers yet. Add the API account the gateway should call.",
  restricted: "Provider accounts are managed by an organization owner.",
  columns: {
    name: "Name",
    api: "API",
    baseUrl: "Base URL",
    models: "Models",
    action: "Action",
  },
  addModels: "Add models",
  modelCount: (count: string) => `${count} models`,
  delete: "Delete",
  secretNote:
    "The API key is stored encrypted and is not shown again. Models for a provider live on the Models page.",
  secretHints: {
    google_ai_studio:
      "A Gemini API key from Google AI Studio. It is sent as a bearer token. A service-account file is not this key.",
    vertex_ai:
      "An access token from gcloud auth print-access-token, or a service-account JSON key. A JSON key is exchanged for a short-lived token and is not sent upstream.",
    bedrock:
      "An Amazon Bedrock API key. The gateway calls bedrock-runtime with Authorization: Bearer. An IAM access key id is not this key.",
    bedrock_mantle:
      "An Amazon Bedrock API key. Most Mantle models use the /v1 prefix. Use /openai/v1 only when the model card says that path.",
    meta: "A Meta Model API key. It starts with LLM_ and is sent as a bearer token to api.meta.ai.",
    openrouter:
      "An OpenRouter API key. It starts with sk-or-v1- and is sent as a bearer token to openrouter.ai.",
  },
  deleteConfirm: (name: string, extra: string) => `Delete “${name}”?${extra}`,
  deleteCascade: (count: string, modelWord: string) =>
    ` This also removes its ${count} ${modelWord} and any routes that use them.`,
  modelSingular: "model",
  modelPlural: "models",
  dialog: {
    title: "Add a provider",
    description:
      "Name the account, choose the API it speaks, and paste its key. You add models after this is saved.",
    nameLabel: "Name",
    nameHint: "A name you will recognize, such as Nebius or Production OpenAI.",
    apiLabel: "API",
    searchApis: "Search APIs",
    noApiMatch: "No API matches that search.",
    gcpProjectLabel: "Google Cloud project",
    gcpProjectHint: "The project id, not the project number.",
    gcpProjectPlaceholder: "my-vertex-project",
    locationLabel: "Location",
    locationHint:
      "global, or a region such as us-central1. This chooses the Vertex host.",
    awsRegionLabel: "AWS region",
    awsRegionHint: "The region in the Bedrock hostname.",
    awsRegionPlaceholder: "us-east-1",
    pathPrefixLabel: "Path prefix",
    pathPrefixHint:
      "Most models use /v1. Switch to /openai/v1 when the model card says the model is not served on /v1.",
    pathPrefixV1: "/v1",
    pathPrefixOpenai: "/openai/v1",
    baseUrlLabel: "Base URL",
    baseUrlHint: "The API root, starting with https.",
    baseUrlPlaceholder: "https://api.example.com/v1",
    secretTokenLabel: "Access token or service-account JSON",
    secretKeyLabel: "API key",
    secretDefaultHint: "Stored encrypted. It cannot be shown again.",
    searchEngineLabel: "Search engine",
    searchEngineHint: "The base URL below replaces this engine's vendor host, including for a self-hosted server.",
    searchBaseHint:
      "Always editable. Leave the vendor URL, or replace it with your own https host. SearXNG, DuckDuckGo, and AgentCore need the host you run.",
    searchKeyOptionalHint: "Optional for this engine. Leave it empty when the server does not use a key.",
    secretBasicLabel: "Login:password",
    searchBasicHint: "DataForSEO uses login:password.",
    searchYouHint:
      "Leave the key empty and clear the base URL to use the keyless You.com agent search URL.",
    searchToolHint: "Defaults to web-search-tool___WebSearch. The name must end with ___WebSearch.",
    anthropicVersionLabel: "Anthropic version",
    anthropicVersionHint: "Optional. Leave blank to use the gateway default.",
    cancel: "Cancel",
    save: "Save provider",
  },
} as const;
