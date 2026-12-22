import { CAPABILITY_LABELS, PROVIDER_LABELS, STRATEGY_LABELS } from "../constants";
import type { Capability, ProviderName } from "../types";

export function capabilityLabel(value: string): string {
  return CAPABILITY_LABELS[value as Capability] ?? value;
}

export function providerLabel(value: string): string {
  return PROVIDER_LABELS[value as ProviderName] ?? value;
}

export function strategyLabel(value: string): string {
  return STRATEGY_LABELS[value] ?? value;
}
