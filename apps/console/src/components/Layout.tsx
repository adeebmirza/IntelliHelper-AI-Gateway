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
import { Label } from "../ui-kit/components/ui/label";
import { NativeSelect } from "../ui-kit/components/ui/native-select";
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
      { to: "/providers", label: TEXT.layout.nav.links.providers, icon: PlugIcon },
      { to: "/search", label: TEXT.layout.nav.links.searchTools, icon: SearchIcon },
      { to: "/models", label: TEXT.layout.nav.links.models, icon: BoxesIcon },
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
  const current = groups.flatMap((group) => group.links).find((link) => link.to === location.pathname);

  return (
    <SidebarProvider>
      <Sidebar>
        <SidebarHeader className="gap-1 px-4 py-4">
          <div className="flex items-center gap-2">
            <BrandLogo size="sm" />
            <p className="text-sm font-semibold tracking-tight group-data-[state=collapsed]/sidebar:hidden">
              {TEXT.app.name}
            </p>
          </div>
          <TypographyMuted className="mt-0 group-data-[state=collapsed]/sidebar:hidden">
            {TEXT.app.tagline}
          </TypographyMuted>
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
                        active={location.pathname === link.to}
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
                <NativeSelect
                  id="org-switcher"
                  width="fit"
                  className="min-w-48"
                  value={orgId ?? ""}
                  onChange={(event) => setOrgId(event.target.value)}
                >
                  {orgs.map((org) => (
                    <option key={org.id} value={org.id}>
                      {org.name}
                    </option>
                  ))}
                </NativeSelect>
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
