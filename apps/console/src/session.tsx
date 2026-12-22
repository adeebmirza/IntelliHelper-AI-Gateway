import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
  type ReactNode,
} from "react";

import "./lib/api/configure";
import { TEXT } from "./constants";
import { ApiError, errorMessage } from "./lib/api/errors";
import { rest } from "./lib/api/singleton";
import type { Me, Org } from "./types";

type Status = "loading" | "anonymous" | "ready" | "error";

export interface SessionValue {
  status: Status;
  me: Me | null;
  orgs: Org[];
  orgId: string | null;
  error: string | null;
  setOrgId: (orgId: string) => void;
  refresh: () => Promise<void>;
  logout: () => Promise<void>;
}

const SessionContext = createContext<SessionValue | null>(null);

export function SessionProvider({ children }: { children: ReactNode }) {
  const [status, setStatus] = useState<Status>("loading");
  const [me, setMe] = useState<Me | null>(null);
  const [orgs, setOrgs] = useState<Org[]>([]);
  const [orgId, setOrgId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    setStatus("loading");
    setError(null);
    try {
      const current = await rest.me();
      setMe(current);
      if (current.must_change_password) {
        setOrgs([]);
        setOrgId(null);
        setStatus("ready");
        return;
      }
      const list = await rest.orgs();
      setOrgs(list);
      setOrgId((previous) =>
        previous && list.some((org) => org.id === previous) ? previous : (list[0]?.id ?? null),
      );
      setStatus("ready");
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) {
        setMe(null);
        setOrgs([]);
        setOrgId(null);
        setStatus("anonymous");
        return;
      }
      setError(errorMessage(err));
      setStatus("error");
    }
  }, []);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const logout = useCallback(async () => {
    await rest.logout();
    setMe(null);
    setOrgs([]);
    setOrgId(null);
    setStatus("anonymous");
  }, []);

  const value = useMemo<SessionValue>(
    () => ({ status, me, orgs, orgId, error, setOrgId, refresh, logout }),
    [status, me, orgs, orgId, error, refresh, logout],
  );

  return <SessionContext.Provider value={value}>{children}</SessionContext.Provider>;
}

export function useSession(): SessionValue {
  const value = useContext(SessionContext);
  if (!value) {
    throw new Error(TEXT.errors.internal.missingSessionProvider);
  }
  return value;
}
