/** USD per million tokens, as typed in the console, to integer micro-USD. */

export function usdPerMillionToMicro(raw: string): number | null | "invalid" {
  const text = raw.trim();
  if (!text) {
    return null;
  }
  if (!/^\d+(\.\d{1,6})?$/.test(text)) {
    return "invalid";
  }
  const [whole, fraction = ""] = text.split(".");
  const micros = Number(whole) * 1_000_000 + Number((fraction + "000000").slice(0, 6));
  if (!Number.isSafeInteger(micros)) {
    return "invalid";
  }
  return micros;
}

export function microToUsdInput(micro: number | null): string {
  if (micro == null) {
    return "";
  }
  return (micro / 1_000_000).toFixed(6).replace(/0+$/, "").replace(/\.$/, "");
}

export function formatUsdPerMillion(micro: number | null): string {
  const text = microToUsdInput(micro);
  return text ? `$${text}` : "—";
}
