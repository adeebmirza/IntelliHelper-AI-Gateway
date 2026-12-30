import { Suspense } from "react";
import { NavLink, Outlet, useLocation } from "react-router-dom";
import type { ReactElement } from "react";

import { BrandLogo } from "./BrandLogo";
import { Loading } from "./States";
import { ModeToggle } from "./ModeToggle";
import { TEXT } from "../constants";
import { allowsAnyTeam } from "../rbac";
import { useSession } from "../session";
import { Button } from "../ui-kit/components/ui/button";
import {
  BoxesIcon,
  EyeIcon,
  FolderIcon,
  KeyRoundIcon,
  ListIcon,
  LogOutIcon,
  PlayIcon,
  PlugIcon,
  SearchIcon,
  SlidersIcon,
  SplitIcon,
  TableIcon,
  UsersIcon,
  type IconProps,
} from "../ui-kit/components/ui/icons";
import { Combobox } from "../ui-kit/components/ui/combobox";
import { Label } from "../ui-kit/components/ui/label";
import {
  Sidebar,
  SidebarContent,
  SidebarFooter,
  SidebarGroup,
  SidebarGroupContent,
  SidebarGroupLabel,
  SidebarHeader,
  SidebarInset,
  SidebarMenu,
  SidebarMenuButton,
  SidebarMenuItem,
  SidebarProvider,
  SidebarTrigger,
} from "../ui-kit/components/ui/sidebar";
import { TypographyMuted } from "../ui-kit/components/ui/typography";

const GROUPS: {
  label: string;
  links: { to: string; label: string; icon: (props: IconProps) => ReactElement; permission?: string }[];
}[] = [
  {
    label: TEXT.layout.nav.groups.start,
    links: [{ to: "/", label: TEXT.layout.nav.links.getStarted, icon: PlayIcon }],
  },
  {
    label: TEXT.layout.nav.groups.callModel,
    links: [
      { to: "/providers", label: TEXT.layout.nav.links.providers, icon: PlugIcon, permission: "credential.read" },
      { to: "/search", label: TEXT.layout.nav.links.searchTools, icon: SearchIcon, permission: "credential.read" },
      { to: "/models", label: TEXT.layout.nav.links.models, icon: BoxesIcon, permission: "deployment.read" },
      { to: "/routes", label: TEXT.layout.nav.links.routes, icon: SplitIcon },
      { to: "/keys", label: TEXT.layout.nav.links.apiKeys, icon: KeyRoundIcon },
    ],
  },
  {
    label: TEXT.layout.nav.groups.activity,
    links: [
      { to: "/usage", label: TEXT.layout.nav.links.usage, icon: TableIcon },
      { to: "/logs", label: TEXT.layout.nav.links.logs, icon: ListIcon, permission: "request.read" },
    ],
  },
  {
    label: TEXT.layout.nav.groups.access,
    links: [
      { to: "/projects", label: TEXT.layout.nav.links.projects, icon: FolderIcon },
      { to: "/teams", label: TEXT.layout.nav.links.teams, icon: UsersIcon },
      { to: "/limits", label: TEXT.layout.nav.links.limits, icon: SlidersIcon },
      { to: "/audit", label: TEXT.layout.nav.links.audit, icon: EyeIcon, permission: "audit.read" },
    ],
  },
];

export function Layout() {
  const { me, orgs, orgId, setOrgId, logout } = useSession();
  const location = useLocation();

  const groups = GROUPS.map((group) => ({
    ...group,
    links: group.links.filter(
      (link) => !link.permission || Boolean(me && orgId && allowsAnyTeam(me, link.permission, orgId)),
    ),
  })).filter((group) => group.links.length > 0);
  const current = groups.flatMap((group) => group.links).find((link) =>
    link.to === "/"
      ? location.pathname === "/"
      : location.pathname === link.to || location.pathname.startsWith(`${link.to}/`),
  );

  return (
    <SidebarProvider>
      <Sidebar>
        <SidebarHeader className="justify-center p-2">
          <NavLink
            to="/"
            end
            aria-label={TEXT.app.name}
            title={TEXT.app.name}
            className="flex items-center gap-2.5 rounded-xl px-2 py-2 transition-colors hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background group-data-[state=collapsed]/sidebar:justify-center group-data-[state=collapsed]/sidebar:p-0"
          >
            <BrandLogo size="sm" />
            <span className="flex min-w-0 flex-col group-data-[state=collapsed]/sidebar:hidden">
              <span className="truncate text-sm font-semibold tracking-tight">{TEXT.app.name}</span>
              <span className="truncate text-xs text-muted-foreground">{TEXT.app.tagline}</span>
            </span>
          </NavLink>
        </SidebarHeader>
        <SidebarContent>
          {groups.map((group) => (
            <SidebarGroup key={group.label}>
              <SidebarGroupLabel>{group.label}</SidebarGroupLabel>
              <SidebarGroupContent>
                <SidebarMenu>
                  {group.links.map((link) => (
                    <SidebarMenuItem key={link.to}>
                      <SidebarMenuButton
                        asChild
                        active={location.pathname === link.to || (link.to !== "/" && location.pathname.startsWith(`${link.to}/`))}
                        tooltip={link.label}
                      >
                        <NavLink to={link.to} end={link.to === "/"}>
                          <link.icon />
                          <span>{link.label}</span>
                        </NavLink>
                      </SidebarMenuButton>
                    </SidebarMenuItem>
                  ))}
                </SidebarMenu>
              </SidebarGroupContent>
            </SidebarGroup>
          ))}
        </SidebarContent>
        <SidebarFooter className="gap-3 p-4">
          <TypographyMuted className="mt-0 truncate group-data-[state=collapsed]/sidebar:hidden">
            {me?.email}
          </TypographyMuted>
          <Button
            type="button"
            variant="outline"
            size="sm"
            aria-label={TEXT.layout.signOut}
            className="group-data-[state=collapsed]/sidebar:size-9 group-data-[state=collapsed]/sidebar:px-0"
            onClick={() => void logout()}
          >
            <LogOutIcon className="hidden group-data-[state=collapsed]/sidebar:block" />
            <span className="group-data-[state=collapsed]/sidebar:hidden">{TEXT.layout.signOut}</span>
          </Button>
        </SidebarFooter>
      </Sidebar>
      <SidebarInset>
        <header className="flex items-center gap-3 border-b border-border px-4 py-3">
          <SidebarTrigger />
          <p className="text-sm font-medium">{current?.label ?? TEXT.app.name}</p>
          <div className="ml-auto flex items-center gap-2">
            {orgs.length === 0 ? (
              <TypographyMuted className="mt-0">{TEXT.layout.noOrganization}</TypographyMuted>
            ) : orgs.length === 1 ? (
              <TypographyMuted className="mt-0">{orgs[0]?.name}</TypographyMuted>
            ) : (
              <>
                <Label htmlFor="org-switcher">{TEXT.layout.organization}</Label>
                <Combobox
                  id="org-switcher"
                  className="w-56"
                  options={orgs.map((org) => ({ value: org.id, label: org.name }))}
                  value={orgId ?? ""}
                  searchPlaceholder={TEXT.common.search}
                  emptyMessage={TEXT.common.noMatch}
                  onValueChange={setOrgId}
                />
              </>
            )}
            <ModeToggle />
          </div>
        </header>
        <div className="min-h-0 flex-1 overflow-auto p-6">
          <Suspense fallback={<Loading />}>
            <Outlet />
          </Suspense>
        </div>
      </SidebarInset>
    </SidebarProvider>
  );
}
