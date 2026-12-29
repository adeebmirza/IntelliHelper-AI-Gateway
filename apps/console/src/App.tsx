import type { ReactNode } from "react";
import { BrowserRouter, Navigate, Route, Routes, useLocation } from "react-router-dom";

import { Layout } from "./components/Layout";
import { ErrorBanner, Loading } from "./components/States";
import { AuditPage } from "./pages/AuditPage";
import { ChangePasswordPage } from "./pages/ChangePasswordPage";
import { KeysPage } from "./pages/KeysPage";
import { LimitsPage } from "./pages/LimitsPage";
import { HomePage } from "./pages/HomePage";
import { LoginPage } from "./pages/LoginPage";
import { LogsPage } from "./pages/LogsPage";
import { ModelsPage } from "./pages/ModelsPage";
import { ProjectsPage } from "./pages/ProjectsPage";
import { ProvidersPage } from "./pages/ProvidersPage";
import { RoutesPage } from "./pages/RoutesPage";
import { SearchToolsPage } from "./pages/SearchToolsPage";
import { TeamsPage } from "./pages/TeamsPage";
import { UsagePage } from "./pages/UsagePage";
import { AppProviders } from "./app/providers";
import { TEXT } from "./constants";
import { SessionProvider, useSession } from "./session";

function RequireSession({ children }: { children: ReactNode }) {
  const { status, me, error, refresh } = useSession();
  const location = useLocation();

  if (status === "loading") {
    return <Loading />;
  }
  if (status === "error") {
    return (
      <ErrorBanner
        message={error ?? TEXT.app.loadError}
        onRetry={() => void refresh()}
      />
    );
  }
  if (status === "anonymous" || !me) {
    return <Navigate to="/login" replace />;
  }
  if (me.must_change_password && location.pathname !== "/password") {
    return <Navigate to="/password" replace />;
  }
  return <>{children}</>;
}

export function App() {
  return (
    <AppProviders>
      <SessionProvider>
        <BrowserRouter>
        <Routes>
          <Route path="/login" element={<LoginPage />} />
          <Route
            path="/password"
            element={
              <RequireSession>
                <ChangePasswordPage />
              </RequireSession>
            }
          />
          <Route
            element={
              <RequireSession>
                <Layout />
              </RequireSession>
            }
          >
            <Route index element={<HomePage />} />
            <Route path="teams" element={<TeamsPage />} />
            <Route path="projects" element={<ProjectsPage />} />
            <Route path="keys" element={<KeysPage />} />
            <Route path="providers" element={<ProvidersPage />} />
            <Route path="search" element={<SearchToolsPage />} />
            <Route path="models" element={<ModelsPage />} />
            <Route path="routes" element={<RoutesPage />} />
            <Route path="limits" element={<LimitsPage />} />
            <Route path="usage" element={<UsagePage />} />
            <Route path="logs" element={<LogsPage />} />
            <Route path="audit" element={<AuditPage />} />
          </Route>
          <Route path="*" element={<Navigate to="/" replace />} />
        </Routes>
        </BrowserRouter>
      </SessionProvider>
    </AppProviders>
  );
}
