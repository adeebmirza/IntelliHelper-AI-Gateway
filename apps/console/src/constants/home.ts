export const home = {
  header: {
    title: "Get started",
    description:
      "Apps call this gateway. You decide which provider answers each model name, then watch usage and logs from here.",
  },
  cards: {
    projects: "Projects",
    routedModels: "Routed models",
    recordedRequests: "Recorded requests",
  },
  steps: [
    {
      title: "Connect a provider",
      detail: "Save the API key and base URL for OpenAI, Anthropic, or another compatible API.",
      action: "Add a provider",
    },
    {
      title: "Add the upstream models",
      detail: "Name each model that provider can serve, such as a chat or embeddings model.",
      action: "Add a model",
    },
    {
      title: "Publish a route",
      detail: "Choose the model name your app sends, and which upstream model answers it.",
      action: "Publish a route",
    },
    {
      title: "Issue an API key",
      detail: "Your app sends this key to the gateway. The secret is shown only once.",
      action: "Issue an API key",
    },
  ],
  stepNumber: (index: number) => `Step ${index + 1}`,
  stepDoneSuffix: " · Done",
  callModel: {
    title: "Call a model",
    readyDescription:
      "Send the request to the gateway, not to the provider. Use a key from API keys.",
    notReadyDescription:
      "Finish the first three steps, then your app can call the gateway like this.",
    defaultModelName: "your-model-name",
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
} as const;
