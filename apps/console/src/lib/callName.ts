const ILLEGAL_CALL_NAME = /[\u0000-\u001f/\\?#%]/;
const ILLEGAL_CALL_NAME_GLOBAL = /[\u0000-\u001f/\\?#%]/g;

/** A call name an app can send. Slashes and other reserved characters become spaces. */
export function suggestedCallName(providerModel: string, provider?: string): string {
  const source =
    provider === "vertex_ai"
      ? (providerModel.split("/").filter(Boolean).pop() ?? providerModel)
      : providerModel;
  return source.replace(ILLEGAL_CALL_NAME_GLOBAL, " ").replace(/\s+/g, " ").trim().slice(0, 200);
}

export function illegalCallName(value: string): boolean {
  const name = value.trim();
  return name.length === 0 || name.length > 200 || ILLEGAL_CALL_NAME.test(name);
}
