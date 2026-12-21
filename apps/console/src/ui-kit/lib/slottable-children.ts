import { createElement, Fragment, type ReactNode } from "react";

/**
 * Radix Slot (asChild) requires exactly one React element child.
 * Extra siblings (indicators, fragments of falsy && nodes) throw:
 * "Slot failed to slot onto its children".
 */
export function slottableChildren(
  asChild: boolean,
  children: ReactNode,
  extra?: ReactNode,
): ReactNode {
  if (asChild) return children;
  return createElement(Fragment, null, extra, children);
}
