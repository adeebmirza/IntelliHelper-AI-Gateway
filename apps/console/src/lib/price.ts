import { TEXT } from "../constants";
import { formatUsdFromMicro } from "./format";

/** A dollar amount such as "10" or "10.50", as integer micro-USD. */

export function usdToMicro(raw: string): number | null | "invalid" {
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

/** USD per million tokens, as typed in the console, to integer micro-USD. */
export function usdPerMillionToMicro(raw: string): number | null | "invalid" {
  return usdToMicro(raw);
}

export function microToUsdInput(micro: number | null): string {
  if (micro == null) {
    return "";
  }
  return (micro / 1_000_000).toFixed(6).replace(/0+$/, "").replace(/\.$/, "");
}

/** Spend in micro-USD, formatted in the viewer's locale. */
export function formatUsd(micro: number): string {
  return formatUsdFromMicro(micro);
}

export function formatUsdPerMillion(micro: number | null): string {
  const text = microToUsdInput(micro);
  return text ? `${TEXT.common.usdPrefix}${text}` : TEXT.common.dash;
}
