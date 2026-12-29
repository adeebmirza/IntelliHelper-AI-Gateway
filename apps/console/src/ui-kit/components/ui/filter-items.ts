/**
 * Case-insensitive filter shared by the searchable select.
 * A match is any query that appears in the label, the value, or a keyword.
 */

export type FilterableItem = {
  value: string;
  label: string;
  keywords?: readonly string[];
  disabled?: boolean;
};

export function filterItems<T extends FilterableItem>(
  items: readonly T[],
  query: string,
): T[] {
  const normalized = query.trim().toLowerCase();
  if (!normalized) {
    return [...items];
  }

  return items.filter((item) => {
    if (item.label.toLowerCase().includes(normalized)) {
      return true;
    }
    if (item.value.toLowerCase().includes(normalized)) {
      return true;
    }
    return (item.keywords ?? []).some((keyword) => keyword.toLowerCase().includes(normalized));
  });
}

export function resolveItemLabel(
  items: readonly FilterableItem[],
  value: string | undefined | null,
): string {
  if (value == null) {
    return "";
  }
  const match = items.find((item) => item.value === value);
  if (match) {
    return match.label;
  }
  return value === "" ? "" : value;
}
