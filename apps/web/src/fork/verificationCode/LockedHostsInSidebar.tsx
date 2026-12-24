import { useGT } from "gt-react";
import { LockIcon } from "lucide-react";

import { SidebarMenu, SidebarMenuButton, SidebarMenuItem } from "~/components/ui/sidebar";
import { useLockedHosts } from "./state";
import { UnlockDialog } from "./Unlock";

/** Their threads are not listed, so this is where the sidebar says why. */
export function LockedHostsInSidebar() {
  const gt = useGT();
  const hosts = useLockedHosts();
  if (hosts.size === 0) return null;
  return (
    <SidebarMenu>
      {[...hosts].map(([environmentId, host]) => (
        <SidebarMenuItem key={environmentId}>
          <UnlockDialog
            environmentId={environmentId}
            host={host}
            trigger={
              <SidebarMenuButton>
                <LockIcon />
                <span className="min-w-0 flex-1 truncate">{host}</span>
                <span className="shrink-0 text-xs text-muted-foreground">
                  {gt({ context: "a machine that wants a verification code" })`Locked`}
                </span>
              </SidebarMenuButton>
            }
          />
        </SidebarMenuItem>
      ))}
    </SidebarMenu>
  );
}
