import { createContext, useContext } from "react";

/** When true, field primitives ignore the `autoFocus` prop (used by Drawer). */
export const SuppressAutofocusContext = createContext(false);

export function useResolvedAutoFocus(autoFocus?: boolean) {
  const suppress = useContext(SuppressAutofocusContext);
  return Boolean(autoFocus) && !suppress;
}
