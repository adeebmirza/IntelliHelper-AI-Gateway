export const home = {
  header: {
    title: "Get started",
    description:
      "Connect a provider, publish a model name, and give your app a key. This page shows what is ready and what your apps have called.",
    namedDescription: (name: string) =>
      `${name}, connect a provider, publish a model name, and give your app a key. This page shows what is ready and what your apps have called.`,
  },
  progress: (done: number, total: number) => `${done} of ${total} steps done`,
  readyBadge: "Ready to call",
  cards: {
    projects: "Projects",
    projectsHint: "Where keys and models live",
    routedModels: "Models you can call",
    routedModelsHint: "Names your app can send",
    recordedRequests: "Requests",
    recordedRequestsHint: "Last 90 days",
    tokens: "Tokens",
    tokensHint: "Input and output, last 90 days",
    unavailable: "Not shown for this role",
  },
  steps: [
    {
      title: "Connect a provider",
      detail: "Save the API key and base URL for OpenAI, Anthropic, or another compatible API.",
      action: "Add a provider",
    },
    {
      title: "Add a model",
      detail: "Pick the provider model and a project. Saving publishes the name your app sends.",
      action: "Add a model",
    },
    {
      title: "Issue an API key",
      detail: "Your app sends this key to the gateway. The secret is shown only once.",
      action: "Issue an API key",
    },
  ],
  status: {
    done: "Done",
    next: "Next",
    waiting: "Later",
    open: "Open",
  },
  callModel: {
    title: "Call a model",
    readyDescription: "Send the request to the gateway, not to the provider. Use a key from API keys.",
    notReadyDescription: "Finish the setup steps, then your app can call the gateway like this.",
    defaultModelName: "your-model-name",
    endpoint: "POST /v1/chat/completions",
    copy: "Copy example",
    gatewayToken: "$GATEWAY",
    apiKeyToken: "$API_KEY",
    example: (model: string) =>
      `curl "$GATEWAY/v1/chat/completions" \\
  -H "Authorization: Bearer $API_KEY" \\
  -H "Content-Type: application/json" \\
  -d '{
    "model": "${model}",
    "messages": [{ "role": "user", "content": "Hello" }]
  }'`,
    afterGateway: " is the gateway address, separate from this console.",
    afterApiKey: " is the secret shown when you issue a key.",
    traffic: (inputTokens: string, outputTokens: string) =>
      `Traffic so far: ${inputTokens} input tokens and ${outputTokens} output tokens.`,
  },
  activity: {
    title: "What apps called",
    range: "Last 90 days. Analytics breaks this down by team, key, and price.",
    spent: (amount: string) => `Last 90 days · ${amount} recorded`,
    empty: "No calls in the last 90 days. After your app uses a key, those calls show up here.",
    hidden: "Usage for this role is not shown here.",
    open: "Open analytics",
  },
  shortcuts: {
    title: "Around the console",
    models: "Publish the model names your app sends.",
    keys: "Issue the secret your app sends to the gateway.",
    routes: "Send a model name to a backup, or split traffic.",
    analytics: "Read tokens, cache, and cost from recorded calls.",
    projects: "Group keys and models by environment.",
    teams: "See who belongs to each team.",
    logs: "Read each request, status, and latency.",
  },
} as const;
