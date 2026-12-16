import { NavLink, Outlet } from "react-router-dom";

import { allowsAnyTeam } from "../rbac";
import { useSession } from "../session";

const LINKS: { to: string; label: string; permission?: string }[] = [
  { to: "/teams", label: "Teams" },
  { to: "/projects", label: "Projects" },
  { to: "/keys", label: "API keys" },
  { to: "/providers", label: "Providers" },
  { to: "/routes", label: "Routes" },
  { to: "/limits", label: "Limits" },
  { to: "/usage", label: "Usage" },
  { to: "/logs", label: "Logs", permission: "request.read" },
  { to: "/audit", label: "Audit", permission: "audit.read" },
];

export function Layout() {
  const { me, orgs, orgId, setOrgId, logout } = useSession();

  const links = LINKS.filter(
    (link) => !link.permission || Boolean(me && orgId && allowsAnyTeam(me, link.permission, orgId)),
  );

  return (
    <div className="app">
      <header className="app-header">
        <h1>IntelliHelper Gateway</h1>
        <div className="org-switcher">
          {orgs.length === 0 ? (
            <p className="state empty">No organization</p>
          ) : (
            <>
              <label htmlFor="org-switcher">Organization</label>
              <select
                id="org-switcher"
                value={orgId ?? ""}
                onChange={(event) => setOrgId(event.target.value)}
              >
                {orgs.map((org) => (
                  <option key={org.id} value={org.id}>
                    {org.name}
                  </option>
                ))}
              </select>
            </>
          )}
        </div>
        <nav className="app-nav">
          {links.map((link) => (
            <NavLink key={link.to} to={link.to}>
              {link.label}
            </NavLink>
          ))}
        </nav>
        <div className="session">
          <span>{me?.email}</span>
          <button type="button" onClick={() => void logout()}>
            Sign out
          </button>
        </div>
      </header>
      <main className="app-main">
        <Outlet />
      </main>
    </div>
  );
}
