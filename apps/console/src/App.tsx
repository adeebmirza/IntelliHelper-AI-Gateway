import { lazy, Suspense, type ReactNode } from "react";
import { BrowserRouter, Navigate, Route, Routes, useLocation } from "react-router-dom";

import { Layout } from "./components/Layout";
import { ErrorBanner, Loading } from "./components/States";

const AuditPage = lazy(() => import("./pages/AuditPage").then((m) => ({ default: m.AuditPage })));
const ChangePasswordPage = lazy(() =>
  import("./pages/ChangePasswordPage").then((m) => ({ default: m.ChangePasswordPage })),
);
const KeysPage = lazy(() => import("./pages/KeysPage").then((m) => ({ default: m.KeysPage })));
const LimitsPage = lazy(() => import("./pages/LimitsPage").then((m) => ({ default: m.LimitsPage })));
const HomePage = lazy(() => import("./pages/HomePage").then((m) => ({ default: m.HomePage })));
const JoinPage = lazy(() => import("./pages/JoinPage").then((m) => ({ default: m.JoinPage })));
const LoginPage = lazy(() => import("./pages/LoginPage").then((m) => ({ default: m.LoginPage })));
const LogsPage = lazy(() => import("./pages/LogsPage").then((m) => ({ default: m.LogsPage })));
const ModelsPage = lazy(() => import("./pages/ModelsPage").then((m) => ({ default: m.ModelsPage })));
const ModelFormPage = lazy(() => import("./pages/ModelFormPage").then((m) => ({ default: m.ModelFormPage })));
const ProjectsPage = lazy(() => import("./pages/ProjectsPage").then((m) => ({ default: m.ProjectsPage })));
const ProjectDetailPage = lazy(() =>
  import("./pages/ProjectDetailPage").then((m) => ({ default: m.ProjectDetailPage })),
);
const ProvidersPage = lazy(() => import("./pages/ProvidersPage").then((m) => ({ default: m.ProvidersPage })));
const RoutesPage = lazy(() => import("./pages/RoutesPage").then((m) => ({ default: m.RoutesPage })));
const SearchToolsPage = lazy(() =>
  import("./pages/SearchToolsPage").then((m) => ({ default: m.SearchToolsPage })),
);
const TeamsPage = lazy(() => import("./pages/TeamsPage").then((m) => ({ default: m.TeamsPage })));
const TeamDetailPage = lazy(() => import("./pages/TeamDetailPage").then((m) => ({ default: m.TeamDetailPage })));
const UsagePage = lazy(() => import("./pages/UsagePage").then((m) => ({ default: m.UsagePage })));

function Page({ children }: { children: ReactNode }) {
  return <Suspense fallback={<Loading />}>{children}</Suspense>;
}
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
          <Route path="/login" element={<Page><LoginPage /></Page>} />
          <Route path="/join/:invitationId" element={<Page><JoinPage /></Page>} />
          <Route
            path="/password"
            element={
              <RequireSession>
                <Page>
                  <ChangePasswordPage />
                </Page>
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
            <Route path="teams/:teamId" element={<TeamDetailPage />} />
            <Route path="teams" element={<TeamsPage />} />
            <Route path="projects/:projectId" element={<ProjectDetailPage />} />
            <Route path="projects" element={<ProjectsPage />} />
            <Route path="keys" element={<KeysPage />} />
            <Route path="providers" element={<ProvidersPage />} />
            <Route path="search" element={<SearchToolsPage />} />
            <Route path="models/new" element={<ModelFormPage />} />
            <Route path="models/:deploymentId/edit" element={<ModelFormPage />} />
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
