import { NavLink, Outlet } from "react-router-dom";

import { useSession } from "../session";

const LINKS = [
  { to: "/teams", label: "Teams" },
  { to: "/projects", label: "Projects" },
  { to: "/keys", label: "API keys" },
  { to: "/providers", label: "Providers" },
  { to: "/routes", label: "Routes" },
  { to: "/limits", label: "Limits" },
  { to: "/usage", label: "Usage" },
];

export function Layout() {
  const { me, orgs, orgId, setOrgId, logout } = useSession();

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
          {LINKS.map((link) => (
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
