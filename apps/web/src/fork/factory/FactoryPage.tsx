import { textDirection } from "@t3tools/shared/textDirection";
import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { resolveThreadLastVisitedAt } from "../../components/Sidebar.logic";
import { useAtomValue } from "@effect/atom-react";
import { useNavigate } from "@tanstack/react-router";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { progress, noProgress } from "./progress";
import "./factory.css";
import { T, useGT } from "gt-react";
import * as Schema from "effect/Schema";
import {
  memo,
  useEffect,
  useSyncExternalStore,
  useLayoutEffect,
  useRef,
  type ReactNode,
} from "react";
import {
  WorkspaceBreadcrumb,
  WorkspaceBreadcrumbItem,
  WorkspaceBreadcrumbText,
} from "../../components/WorkspaceBreadcrumb";
import { WorkspacePageContainer } from "../../components/WorkspacePageContainer";
import { WorkspacePageHeader } from "../../components/WorkspacePageHeader";
import { SidebarInset } from "../../components/ui/sidebar";
import { Toggle, ToggleGroup } from "../../components/ui/toggle-group";
import { isElectron } from "../../env";
import { useLocalStorage } from "../../hooks/useLocalStorage";
import { useSidebarProjectGroups } from "../../hooks/useSidebarProjectGroups";
import { useProjects, useQuietThreadShells } from "../../state/entities";
import { useEnvironments, usePrimaryEnvironmentId } from "../../state/environments";
import { liveShellEnvironmentIdsAtom } from "../../state/shell";
import { buildThreadRouteParams } from "../../threadRoutes";
import { useUiStateStore } from "../../uiStateStore";
import {
  offices,
  POSES,
  rearrange,
  toWorker,
  type Group,
  type Worker,
} from "@t3tools/client-runtime/state/factory";
import { paint } from "./sprites";
import { Computers, waitingRequests } from "./Programs";
import { subscribeVisibility, visible } from "./visibility";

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

const WorkerButton = memo(function WorkerButton({
  workerKey,
  id,
  environmentId,
  title,
  pose,
  label,
  helper,
  project,
  machine,
  initial,
  live,
}: Pick<Worker, "id" | "environmentId" | "title" | "pose"> & {
  workerKey: string;
  label: string;
  helper: boolean;
  project: string | undefined;
  machine: string | undefined;
  initial: string | null;
  live: boolean;
}) {
  const navigate = useNavigate();
  const count =
    useAtomValue(live ? progress : noProgress, (counts) => counts.get(workerKey)) ?? initial;
  return (
    <button
      type="button"
      className="flex min-w-0 cursor-pointer flex-col items-center rounded-lg px-1 pb-1.5 text-xs hover:bg-background focus-visible:ring-inset focus-visible:ring-2 focus-visible:ring-ring"
      onClick={() =>
        void navigate({
          to: "/$environmentId/$threadId",
          params: buildThreadRouteParams({
            environmentId,
            threadId: id,
          }),
        })
      }
    >
      <Desk id={workerKey} pose={pose} helper={helper} />
      <span
        dir={textDirection(title || id)}
        className="line-clamp-2 w-full wrap-anywhere font-medium"
      >
        {title || id}
      </span>
      <span className={colors[pose]}>
        {label}
        {count && " · " + count}
      </span>
      {project && <span className="block w-full truncate text-muted-foreground">{project}</span>}
      {machine && <span className="block truncate text-muted-foreground">{machine}</span>}
    </button>
  );
});

const ViewSchema = Schema.Struct({
  by: Schema.Literals(["project", "status", "computer"]),
  show: Schema.Literals(["all", ...POSES]),
});
const isBy = Schema.is(ViewSchema.fields.by);
const isShow = Schema.is(ViewSchema.fields.show);
const defaultView: typeof ViewSchema.Type = { by: "project", show: "all" };

export function FactoryView({
  groups,
  workers,
  machines,
  notice,
  requests = 0,
  showCounts = true,
  liveProgress = false,
  children,
}: {
  groups: readonly Group[];
  workers: readonly Worker[];
  machines: ReadonlyMap<EnvironmentId, string>;
  notice?: ReactNode;
  /** Requests to close a program, which wait for the user like a thread that asks. */
  requests?: number;
  showCounts?: boolean;
  liveProgress?: boolean;
  children?: ReactNode;
}) {
  const gt = useGT();

  const shown = useSyncExternalStore(subscribeMotion, motionEnabled);
  const [view, setView] = useLocalStorage("t3code:factory:view", defaultView, ViewSchema);
  const { show } = view;
  // With one computer left there is nothing to group by.
  const by = view.by === "computer" && machines.size < 2 ? "project" : view.by;
  const projects = offices(
    groups,
    show === "all" ? workers : workers.filter((w) => w.pose === show),
  );
  const floor = useRef<HTMLDivElement>(null);
  const moving = workers.some((w) => w.pose === "work" || w.pose === "ask");
  // A continuously running transform wakes the compositor on every display frame,
  // even with steps(2). Advance the paused sprites only on the two actual beats.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Drive visible canvas animations outside React.
  useEffect(() => {
    if (!shown || !moving) return;
    let beat = 0;
    const timer = window.setInterval(() => {
      beat++;
      for (const animation of floor.current?.getAnimations({ subtree: true }) ?? []) {
        if (animation instanceof CSSAnimation && animation.animationName === "factory-type") {
          animation.currentTime = (beat % 4) * 425;
        }
      }
    }, 425);
    return () => window.clearInterval(timer);
  }, [shown, moving]);
  const labels = {
    ask: gt`Needs you`,
    work: gt`Working`,
    bad: gt`Failed`,
    done: gt`Finished`,
    sleep: gt`Idle`,
  };
  const count = (pose: Worker["pose"]) => workers.filter((w) => w.pose === pose).length;
  const working = count("work");
  const waiting = count("ask") + requests;
  const rooms =
    by === "project"
      ? projects.active
      : rearrange(projects.active, (w) =>
          by === "status"
            ? { key: w.pose, name: labels[w.pose] }
            : { key: w.environmentId, name: machines.get(w.environmentId) ?? w.environmentId },
        );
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
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h3 className="font-medium">
                  <T>Offices</T>
                </h3>
                <ToggleGroup
                  aria-label={gt`Group by`}
                  value={[by]}
                  onValueChange={([next]) => {
                    if (isBy(next)) setView({ ...view, by: next });
                  }}
                >
                  <Toggle value="project">{gt({
                    context: "how the workers are grouped",
                  })`Project`}</Toggle>
                  <Toggle value="status">{gt({
                    context: "how the workers are grouped",
                  })`Status`}</Toggle>
                  {machines.size > 1 && (
                    <Toggle value="computer">{gt({
                      context: "how the workers are grouped",
                    })`Computer`}</Toggle>
                  )}
                </ToggleGroup>
              </div>
              {workers.length > 0 && (
                <ToggleGroup
                  aria-label={gt({ context: "verb, which workers to show" })`Show`}
                  variant="default"
                  className="flex-wrap"
                  value={[show]}
                  onValueChange={([next]) => {
                    if (isShow(next)) setView({ ...view, show: next });
                  }}
                >
                  <Toggle value="all">
                    {gt({ context: "all workers" })`All`} {workers.length}
                  </Toggle>
                  {POSES.map((pose) => (
                    <Toggle key={pose} value={pose}>
                      {labels[pose]} {count(pose)}
                    </Toggle>
                  ))}
                </ToggleGroup>
              )}
              {showCounts && !rooms.length && !notice && (
                <p className="text-muted-foreground">
                  {workers.length ? (
                    gt({ context: "no worker in the chosen state" })`Nobody here right now.`
                  ) : (
                    <T>No activity today.</T>
                  )}
                </p>
              )}
              <div
                ref={floor}
                className="grid grid-cols-[repeat(auto-fit,minmax(min(100%,280px),1fr))] gap-3"
              >
                {rooms.map((room) => (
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
                        <WorkerButton
                          key={w.key}
                          workerKey={w.key}
                          id={w.id}
                          environmentId={w.environmentId}
                          title={w.title}
                          pose={w.pose}
                          label={labels[w.pose]}
                          helper={!!w.parent}
                          project={by === "project" ? undefined : w.project}
                          machine={
                            by !== "computer" && machines.size > 1
                              ? machines.get(w.environmentId)
                              : undefined
                          }
                          initial={w.progress}
                          live={liveProgress}
                        />
                      ))}
                    </div>
                  </article>
                ))}
              </div>
              {show === "all" && projects.quiet.length > 0 && (
                <details className="text-xs text-muted-foreground">
                  <summary className="cursor-pointer py-1">{gt`Projects without activity today (${projects.quiet.length})`}</summary>
                  {projects.quiet.join(" · ")}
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

  const requests = useAtomValue(
    waitingRequests(shown ? enabled.map((e) => e.environmentId).filter((id) => live.has(id)) : []),
  );

  const workers: Worker[] = [];
  for (const thread of threads) {
    if (!live.has(thread.environmentId)) continue;
    const key = scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id));
    const worker = toWorker(
      thread,
      resolveThreadLastVisitedAt(thread.lastVisitedAt, visits[key]),
      midnight,
    );
    if (worker) workers.push(worker);
  }
  return (
    <FactoryView
      liveProgress={shown}
      requests={requests}
      groups={groups.filter((g) => g.memberProjectRefs.some((r) => live.has(r.environmentId)))}
      workers={workers}
      machines={machines}
      showCounts={isReady && live.size > 0}
      notice={
        !isReady ? (
          <T>Loading offices…</T>
        ) : enabled.length === 1 && unavailable.length > 0 ? (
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
      {enabled.length ? (
        <Computers
          primary={primary}
          computers={enabled.map(({ environmentId, label, connection }) => ({
            environmentId,
            name: label,
            connection: live.has(environmentId)
              ? "live"
              : connection.phase === "connecting" || connection.phase === "connected"
                ? "connecting"
                : "offline",
            projects: new Map(
              projects.filter((p) => p.environmentId === environmentId).map((p) => [p.id, p.title]),
            ),
            threads: new Map(
              threads.filter((t) => t.environmentId === environmentId).map((t) => [t.id, t.title]),
            ),
          }))}
        />
      ) : isReady ? (
        <T>No computer connected.</T>
      ) : null}
    </FactoryView>
  );
}
