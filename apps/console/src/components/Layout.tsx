import { NavLink, Outlet, useLocation } from "react-router-dom";
import type { ReactElement } from "react";

import { BrandLogo } from "./BrandLogo";
import { ModeToggle } from "./ModeToggle";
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
    label: "Start",
    links: [{ to: "/", label: "Get started", icon: PlayIcon }],
  },
  {
    label: "Call a model",
    links: [
      { to: "/providers", label: "Providers", icon: PlugIcon },
      { to: "/models", label: "Models", icon: BoxesIcon },
      { to: "/routes", label: "Routes", icon: SplitIcon },
      { to: "/keys", label: "API keys", icon: KeyRoundIcon },
    ],
  },
  {
    label: "Activity",
    links: [
      { to: "/usage", label: "Usage", icon: TableIcon },
      { to: "/logs", label: "Logs", icon: ListIcon, permission: "request.read" },
    ],
  },
  {
    label: "Access",
    links: [
      { to: "/projects", label: "Projects", icon: FolderIcon },
      { to: "/teams", label: "Teams", icon: UsersIcon },
      { to: "/limits", label: "Limits", icon: SlidersIcon },
      { to: "/audit", label: "Audit", icon: EyeIcon, permission: "audit.read" },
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
              IntelliHelper
            </p>
          </div>
          <TypographyMuted className="mt-0 group-data-[state=collapsed]/sidebar:hidden">
            Model gateway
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
            aria-label="Sign out"
            className="group-data-[state=collapsed]/sidebar:size-9 group-data-[state=collapsed]/sidebar:px-0"
            onClick={() => void logout()}
          >
            <LogOutIcon className="hidden group-data-[state=collapsed]/sidebar:block" />
            <span className="group-data-[state=collapsed]/sidebar:hidden">Sign out</span>
          </Button>
        </SidebarFooter>
      </Sidebar>
      <SidebarInset>
        <header className="flex items-center gap-3 border-b border-border px-4 py-3">
          <SidebarTrigger />
          <p className="text-sm font-medium">{current?.label ?? "IntelliHelper"}</p>
          <div className="ml-auto flex items-center gap-2">
            {orgs.length === 0 ? (
              <TypographyMuted className="mt-0">No organization</TypographyMuted>
            ) : orgs.length === 1 ? (
              <TypographyMuted className="mt-0">{orgs[0]?.name}</TypographyMuted>
            ) : (
              <>
                <Label htmlFor="org-switcher">Organization</Label>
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
          <Outlet />
        </div>
      </SidebarInset>
    </SidebarProvider>
  );
}
