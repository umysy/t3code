import { useAtomValue } from "@effect/atom-react";
import { useNavigate } from "@tanstack/react-router";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { progress, noProgress } from "./progress";
import "./factory.css";
import { T, useGT } from "gt-react";
import { memo, useSyncExternalStore, useLayoutEffect, useRef, type ReactNode } from "react";
import {
  WorkspaceBreadcrumb,
  WorkspaceBreadcrumbItem,
  WorkspaceBreadcrumbText,
} from "../../components/WorkspaceBreadcrumb";
import { WorkspacePageContainer } from "../../components/WorkspacePageContainer";
import { WorkspacePageHeader } from "../../components/WorkspacePageHeader";
import { SidebarInset } from "../../components/ui/sidebar";
import { isElectron } from "../../env";
import { useSidebarProjectGroups } from "../../hooks/useSidebarProjectGroups";
import { useProjects, useQuietThreadShells } from "../../state/entities";
import { useEnvironments, usePrimaryEnvironmentId } from "../../state/environments";
import { liveShellEnvironmentIdsAtom } from "../../state/shell";
import { buildThreadRouteParams } from "../../threadRoutes";
import { useUiStateStore } from "../../uiStateStore";
import { offices, toWorker, type Group, type Worker } from "./floor";
import { paint } from "./sprites";
import { LivePrograms } from "./Programs";

let observer: IntersectionObserver | undefined;
function observeDesk(element: HTMLSpanElement) {
  const shared = (observer ??= new IntersectionObserver((entries) => {
    for (const entry of entries)
      entry.target.toggleAttribute("data-onscreen", entry.isIntersecting);
  }));
  shared.observe(element);
  return () => shared.unobserve(element);
}
const Desk = memo(function Desk({
  id,
  pose,
  helper,
}: {
  id: string;
  pose: Worker["pose"];
  helper: boolean;
}) {
  const moving = pose === "work" || pose === "ask";
  const ref = useRef<HTMLCanvasElement>(null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Paint the canvas only when its pixels change.
  useLayoutEffect(() => {
    if (ref.current) paint(ref.current, id, pose, helper);
  }, [id, pose, helper]);
  return (
    <span
      ref={moving ? observeDesk : undefined}
      data-factory-desk=""
      className="mx-auto block h-[72px] w-16 overflow-hidden"
      data-moving={moving}
      data-pose={pose}
    >
      <canvas
        aria-hidden
        ref={ref}
        width={moving ? 64 : 32}
        height={36}
        className="h-[72px] max-w-none [image-rendering:pixelated]"
        style={{ width: moving ? 128 : 64 }}
      />
    </span>
  );
});
const colors = {
  ask: "text-amber-700 dark:text-amber-400",
  work: "text-emerald-700 dark:text-emerald-400",
  bad: "text-destructive",
  done: "text-muted-foreground",
  sleep: "text-muted-foreground",
};

export function FactoryView({
  groups,
  workers,
  machines,
  notice,
  showCounts = true,
  children,
}: {
  groups: readonly Group[];
  workers: readonly Worker[];
  machines: ReadonlyMap<EnvironmentId, string>;
  notice?: ReactNode;
  showCounts?: boolean;
  children?: ReactNode;
}) {
  const gt = useGT();
  const navigate = useNavigate();
  const shown = useSyncExternalStore(subscribeMotion, motionEnabled);
  const { active, quiet } = offices(groups, workers);
  const labels = {
    ask: gt`Needs you`,
    work: gt`Working`,
    bad: gt`Failed`,
    done: gt`Finished`,
    sleep: gt`Idle`,
  };
  const working = workers.filter((w) => w.pose === "work").length;
  const waiting = workers.filter((w) => w.pose === "ask").length;
  return (
    <SidebarInset className="h-dvh min-h-0 overflow-hidden overscroll-y-none">
      <WorkspacePageHeader electron={isElectron} className="border-b">
        <WorkspaceBreadcrumb ariaLabel={gt`Factory`} className="flex-1">
          <WorkspaceBreadcrumbItem current>
            <h1 className="truncate">
              <WorkspaceBreadcrumbText>
                <T>Factory</T>
              </WorkspaceBreadcrumbText>
            </h1>
          </WorkspaceBreadcrumbItem>
        </WorkspaceBreadcrumb>
      </WorkspacePageHeader>
      <div
        data-factory-visible={shown}
        className="scrollbar-gutter-both @container min-h-0 flex-1 overflow-auto"
      >
        <WorkspacePageContainer width="expanded" className="gap-4 text-sm">
          <div>
            {showCounts && (
              <h2 className="text-xl font-semibold tracking-tight">{gt`${working} working, ${waiting} waiting for you`}</h2>
            )}
            {notice}
          </div>
          <div className="grid items-start gap-6 @3xl:grid-cols-[minmax(0,1fr)_minmax(330px,36%)]">
            <section className="min-w-0 space-y-3">
              <h3 className="font-medium">
                <T>Offices</T>
              </h3>
              {showCounts && !active.length && !notice && (
                <p className="text-muted-foreground">
                  <T>No activity today.</T>
                </p>
              )}
              <div className="grid grid-cols-[repeat(auto-fit,minmax(min(100%,280px),1fr))] gap-3">
                {active.map((room) => (
                  <article
                    key={room.key}
                    className={
                      room.workers.length > 3
                        ? "col-span-full min-w-0 overflow-hidden rounded-xl border"
                        : "min-w-0 overflow-hidden rounded-xl border"
                    }
                  >
                    <div className="flex items-center gap-2 border-b px-3 py-2">
                      <h4 className="wrap-anywhere font-medium">{room.name}</h4>
                      <span className="text-xs text-muted-foreground">{room.workers.length}</span>
                    </div>
                    <div className="grid grid-cols-[repeat(auto-fit,minmax(min(100%,88px),1fr))] gap-1 bg-muted/30 p-1.5 [background-image:linear-gradient(to_bottom,color-mix(in_srgb,currentColor_4%,transparent)_0_26px,color-mix(in_srgb,currentColor_10%,transparent)_26px_30px,transparent_30px),repeating-linear-gradient(to_bottom,transparent_0_11px,color-mix(in_srgb,currentColor_3%,transparent)_11px_12px)]">
                      {room.workers.map((w) => (
                        <button
                          type="button"
                          key={w.key}
                          className="flex min-w-0 cursor-pointer flex-col items-center rounded-lg px-1 pb-1.5 text-xs hover:bg-background focus-visible:ring-inset focus-visible:ring-2 focus-visible:ring-ring"
                          onClick={() =>
                            void navigate({
                              to: "/$environmentId/$threadId",
                              params: buildThreadRouteParams({
                                environmentId: w.environmentId,
                                threadId: w.id,
                              }),
                            })
                          }
                        >
                          <Desk id={w.key} pose={w.pose} helper={!!w.parent} />
                          <span className="line-clamp-2 w-full wrap-anywhere font-medium">
                            {w.title || w.id}
                          </span>
                          <span className={colors[w.pose]}>
                            {labels[w.pose]}
                            {w.progress && " · " + w.progress}
                          </span>
                          {machines.size > 1 && (
                            <span className="block truncate text-muted-foreground">
                              {machines.get(w.environmentId)}
                            </span>
                          )}
                        </button>
                      ))}
                    </div>
                  </article>
                ))}
              </div>
              {quiet.length > 0 && (
                <details className="text-xs text-muted-foreground">
                  <summary className="cursor-pointer py-1">{gt`Projects without activity today (${quiet.length})`}</summary>
                  {quiet.join(" · ")}
                </details>
              )}
            </section>
            <aside className="min-w-0 space-y-5">{children}</aside>
          </div>
        </WorkspacePageContainer>
      </div>
    </SidebarInset>
  );
}

function subscribeVisibility(refresh: () => void) {
  document.addEventListener("visibilitychange", refresh);
  return () => document.removeEventListener("visibilitychange", refresh);
}
const visible = () => !document.hidden;
const reduced = "(prefers-reduced-motion: reduce)";
const motionEnabled = () => visible() && !window.matchMedia(reduced).matches;
function subscribeMotion(refresh: () => void) {
  const remove = subscribeVisibility(refresh);
  const motion = window.matchMedia(reduced);
  motion.addEventListener("change", refresh);
  return () => {
    remove();
    motion.removeEventListener("change", refresh);
  };
}
function localMidnight() {
  return new Date().setHours(0, 0, 0, 0);
}
export function watchDay(refresh: () => void) {
  const motion = window.matchMedia("(prefers-reduced-motion: reduce)");
  let timer: number | undefined;
  function update() {
    window.clearTimeout(timer);
    refresh();
    if (!document.hidden && !motion.matches) {
      timer = window.setTimeout(update, new Date().setHours(24, 0, 0, 0) - Date.now());
    }
  }
  document.addEventListener("visibilitychange", update);
  window.addEventListener("focus", update);
  motion.addEventListener("change", update);
  update();
  return () => {
    window.clearTimeout(timer);
    document.removeEventListener("visibilitychange", update);
    window.removeEventListener("focus", update);
    motion.removeEventListener("change", update);
  };
}
export function FactoryPage() {
  const gt = useGT();
  const groups = useSidebarProjectGroups();
  const threads = useQuietThreadShells();
  const live = useAtomValue(liveShellEnvironmentIdsAtom);
  const visits = useUiStateStore((s) => s.threadLastVisitedAtById);
  const primary = usePrimaryEnvironmentId();
  const { isReady, environments } = useEnvironments();
  const projects = useProjects();
  const enabled = environments.filter((e) => e.entry.enabled);
  const machines = new Map(enabled.map((e) => [e.environmentId, e.label]));
  const unavailable = enabled.filter((e) => !live.has(e.environmentId));
  const midnight = useSyncExternalStore(watchDay, localMidnight);
  const shown = useSyncExternalStore(subscribeVisibility, visible);
  const counts = useAtomValue(shown ? progress : noProgress);
  const workers: Worker[] = [];
  for (const thread of threads) {
    if (!live.has(thread.environmentId)) continue;
    const worker = toWorker(thread, visits, midnight);
    if (!worker) continue;
    worker.progress = counts.get(worker.key) ?? null;
    workers.push(worker);
  }
  return (
    <FactoryView
      groups={groups.filter((g) => g.memberProjectRefs.some((r) => live.has(r.environmentId)))}
      workers={workers}
      machines={machines}
      showCounts={isReady && live.size > 0}
      notice={
        !isReady ? (
          <T>Loading offices…</T>
        ) : unavailable.length > 0 ? (
          unavailable.map((e) => (
            <p className="mt-1 text-xs text-muted-foreground" key={e.environmentId}>
              {e.connection.phase === "connecting" || e.connection.phase === "connected"
                ? gt`Connecting to ${e.label}…`
                : gt`${e.label} is offline.`}
            </p>
          ))
        ) : null
      }
    >
      {primary && live.has(primary) ? (
        <LivePrograms
          key={primary}
          environmentId={primary}
          projects={
            new Map(projects.filter((p) => p.environmentId === primary).map((p) => [p.id, p.title]))
          }
          threads={
            new Map(threads.filter((t) => t.environmentId === primary).map((t) => [t.id, t.title]))
          }
        />
      ) : isReady && !primary ? (
        <T>No computer connected.</T>
      ) : null}
    </FactoryView>
  );
}
