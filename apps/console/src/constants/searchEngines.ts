export interface SearchField {
  name: string;
  label: string;
  required: boolean;
}

export interface SearchEngine {
  id: string;
  label: string;
  defaultBase: string;
  keyRequired: boolean;
  baseRequired: boolean;
  basicAuth: boolean;
  fields: SearchField[];
}

/** Mirrors `ih_control.providers.search.ENGINES`. An entered base URL replaces `defaultBase`. */
export const SEARCH_ENGINES: SearchEngine[] = [
  { id: "perplexity", label: "Perplexity", defaultBase: "https://api.perplexity.ai", keyRequired: true, baseRequired: false, basicAuth: false, fields: [] },
  { id: "tavily", label: "Tavily", defaultBase: "https://api.tavily.com", keyRequired: true, baseRequired: false, basicAuth: false, fields: [] },
  { id: "parallel_ai", label: "Parallel AI", defaultBase: "https://api.parallel.ai", keyRequired: true, baseRequired: false, basicAuth: false, fields: [] },
  { id: "exa_ai", label: "Exa", defaultBase: "https://api.exa.ai", keyRequired: true, baseRequired: false, basicAuth: false, fields: [] },
  { id: "brave", label: "Brave Search", defaultBase: "https://api.search.brave.com/res/v1/web/search", keyRequired: true, baseRequired: false, basicAuth: false, fields: [] },
  { id: "google_pse", label: "Google Programmable Search", defaultBase: "https://www.googleapis.com/customsearch/v1", keyRequired: true, baseRequired: false, basicAuth: false, fields: [{ name: "cx", label: "Search engine id (cx)", required: true }] },
  { id: "dataforseo", label: "DataForSEO", defaultBase: "https://api.dataforseo.com/v3/serp/google/organic/live/advanced", keyRequired: true, baseRequired: false, basicAuth: true, fields: [] },
  { id: "firecrawl", label: "Firecrawl", defaultBase: "https://api.firecrawl.dev/v2", keyRequired: true, baseRequired: false, basicAuth: false, fields: [] },
  { id: "fastcrw", label: "fastCRW", defaultBase: "https://fastcrw.com/api/v1", keyRequired: true, baseRequired: false, basicAuth: false, fields: [] },
  { id: "searxng", label: "SearXNG", defaultBase: "", keyRequired: false, baseRequired: true, basicAuth: false, fields: [] },
  { id: "linkup", label: "Linkup", defaultBase: "https://api.linkup.so/v1", keyRequired: true, baseRequired: false, basicAuth: false, fields: [] },
  { id: "duckduckgo", label: "DuckDuckGo", defaultBase: "https://api.duckduckgo.com", keyRequired: false, baseRequired: false, basicAuth: false, fields: [] },
  { id: "searchapi", label: "SearchAPI.io", defaultBase: "https://www.searchapi.io/api/v1/search", keyRequired: true, baseRequired: false, basicAuth: false, fields: [] },
  { id: "serper", label: "Serper", defaultBase: "https://google.serper.dev", keyRequired: true, baseRequired: false, basicAuth: false, fields: [] },
  { id: "seltz", label: "Seltz", defaultBase: "https://api.seltz.ai", keyRequired: true, baseRequired: false, basicAuth: false, fields: [] },
  { id: "you_com", label: "You.com", defaultBase: "https://ydc-index.io", keyRequired: false, baseRequired: false, basicAuth: false, fields: [] },
  { id: "apiserpent", label: "APISerpent", defaultBase: "https://apiserpent.com", keyRequired: true, baseRequired: false, basicAuth: false, fields: [] },
  { id: "tinyfish", label: "TinyFish", defaultBase: "https://api.search.tinyfish.ai", keyRequired: true, baseRequired: false, basicAuth: false, fields: [] },
  { id: "nimble", label: "Nimble", defaultBase: "https://sdk.nimbleway.com/v2", keyRequired: true, baseRequired: false, basicAuth: false, fields: [] },
  { id: "webiq", label: "Microsoft Web IQ", defaultBase: "https://api.microsoft.ai/v3", keyRequired: true, baseRequired: false, basicAuth: false, fields: [] },
  { id: "deepseek", label: "DeepSeek", defaultBase: "https://api.deepseek.com", keyRequired: true, baseRequired: false, basicAuth: false, fields: [] },
  { id: "xai", label: "xAI", defaultBase: "https://api.x.ai/v1", keyRequired: true, baseRequired: false, basicAuth: false, fields: [{ name: "model", label: "Search model", required: false }] },
  { id: "agentcore", label: "Bedrock AgentCore", defaultBase: "", keyRequired: true, baseRequired: true, basicAuth: false, fields: [{ name: "tool_name", label: "MCP tool name", required: false }] },
  { id: "bing_grounding", label: "Grounding with Bing", defaultBase: "", keyRequired: true, baseRequired: true, basicAuth: false, fields: [{ name: "model", label: "Foundry model deployment", required: true }] },
];

export function searchEngineById(id: string): SearchEngine | undefined {
  return SEARCH_ENGINES.find((engine) => engine.id === id);
}
