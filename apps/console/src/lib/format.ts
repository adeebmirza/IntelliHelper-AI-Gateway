import { TEXT } from "../constants";

export function formatWhen(value: string | null | undefined): string {
  if (!value) {
    return TEXT.common.dash;
  }
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) {
    return value;
  }
  return new Intl.DateTimeFormat(undefined, {
    dateStyle: "medium",
    timeStyle: "short",
  }).format(date);
}

export function formatCount(value: number): string {
  return new Intl.NumberFormat().format(value);
}

/** Gateway costs are stored as millionths of a US dollar. */
export function formatUsdFromMicro(micro: number): string {
  return new Intl.NumberFormat(undefined, {
    style: "currency",
    currency: "USD",
  }).format(micro / 1_000_000);
}

export function shortId(value: string): string {
  if (value.length <= 14) {
    return value;
  }
  return `${value.slice(0, 10)}${TEXT.common.ellipsis}`;
}
