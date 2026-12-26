import * as DesktopEnvironment from "../../app/DesktopEnvironment.ts";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Latch from "effect/Latch";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Electron from "electron";

import { isAppearanceKey } from "./appearance.ts";
import { serveAppIn } from "./appProtocol.ts";

/** Settings of the window that hold no conversation, by their storage key. */
export type Appearance = Readonly<Record<string, string>>;

/** What the app window knows about its machines. The others keep what was said about them last. */
export interface CodeHosts {
  readonly known: ReadonlyArray<string>;
  readonly required: ReadonlyArray<string>;
  readonly notRequired: ReadonlyArray<string>;
}

/**
 * Keeps the app window's storage in memory while a machine wants a verification code from this
 * device, so that nobody finds its conversations on this disk.
 */
export interface MemoryWindow {
  /** The storage of an app window about to open, or undefined for the ordinary one on disk. */
  readonly openSession: Effect.Effect<Electron.Session | undefined>;
  /** Where that window starts: on the thread that was open when the last one had to close. */
  readonly startUrl: (applicationUrl: string) => string;
  /** Waits until the person is back at the computer. */
  readonly untilBack: Effect.Effect<void>;
  /** True while the app has no window because it is changing windows, not because it was closed. */
  readonly isChangingWindows: () => boolean;
  /** Whether the current app window stores nothing on disk. */
  readonly isActive: () => boolean;
  /** Whether the disk still holds what was saved before; each window that opens tries again. */
  readonly eraseFailed: () => boolean;
  /** Also forgets what this session holds when the person leaves, if they use a memory window. */
  readonly forgetWithWindow: (session: Electron.Session) => void;
  readonly appearance: () => Appearance;
  readonly keepAppearance: (items: Appearance) => Effect.Effect<void>;
  /** Whether a window that opens now would store in memory. */
  readonly setHosts: (hosts: CodeHosts) => Effect.Effect<boolean>;
  /** Drops the window and all it holds; `open` brings the next one. */
  readonly replaceWindow: <E, R>(
    window: Option.Option<Electron.BrowserWindow>,
    open: Effect.Effect<unknown, E, R>,
  ) => Effect.Effect<void, E, R>;
  /** Until `back`, windows stay hidden and reach only the `ownServers`, given as host:port. */
  readonly leave: (ownServers: ReadonlySet<string>) => void;
  readonly back: Effect.Effect<void>;
}

const noop: MemoryWindow = {
  openSession: Effect.undefined,
  startUrl: (applicationUrl) => applicationUrl,
  untilBack: Effect.void,
  isChangingWindows: () => false,
  isActive: () => false,
  eraseFailed: () => false,
  forgetWithWindow: () => undefined,
  appearance: () => ({}),
  keepAppearance: () => Effect.void,
  setHosts: () => Effect.succeed(false),
  replaceWindow: (_window, open) => Effect.asVoid(open),
  leave: () => undefined,
  back: Effect.void,
};

export const MemoryWindow = Context.Reference<MemoryWindow>(
  "@t3tools/desktop/fork/memoryWindow/MemoryWindow",
  { defaultValue: () => noop },
);

const SavedState = Schema.Struct({
  hosts: Schema.Array(Schema.String),
  appearance: Schema.Record(Schema.String, Schema.String),
  /** The ordinary storage holds nothing: it was erased, and no window used it since. */
  diskErased: Schema.Boolean,
  /** When memory windows took over. Captures of the preview browser are files, erased since then. */
  since: Schema.NullOr(Schema.Number),
});
type SavedState = typeof SavedState.Type;
const SavedStateJson = Schema.fromJsonString(SavedState);
const decodeSavedState = Schema.decodeEffect(SavedStateJson);
const encodeSavedState = Schema.encodeEffect(SavedStateJson);

/** Stands in for the machines of a file that cannot be read, until the window names them. */
const UNKNOWN_HOST = "unknown";

const ORDINARY: SavedState = { hosts: [], appearance: {}, diskErased: false, since: null };

// `*://` matches only http and https, so WebSocket schemes are listed separately.
const REMOTE_URLS = ["http://*/*", "https://*/*", "ws://*/*", "wss://*/*"];

/** `#/environment/thread`, the only page worth returning to. Its ids say nothing about its content. */
const threadPage = (url: string): string | null =>
  /^#\/(?!draft\/|settings\/)[^/?]+\/[^/?]+(?=\?|$)/u.exec(URL.parse(url)?.hash ?? "")?.[0] ?? null;

class EraseError extends Schema.TaggedError<EraseError>()("EraseError", {
  cause: Schema.Defect(),
}) {}

const erase = (session: Electron.Session) =>
  Effect.tryPromise({
    try: async () => {
      await session.closeAllConnections();
      await session.clearStorageData();
      await session.clearCache();
      await session.clearCodeCaches({});
    },
    catch: (cause) => new EraseError({ cause }),
  });

const make = Effect.fn("desktop.memoryWindow.make")(function* (
  electron: Pick<typeof Electron.session, "defaultSession" | "fromPartition">,
) {
  const environment = yield* DesktopEnvironment.DesktopEnvironment;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const filePath = path.join(environment.stateDir, "memory-window.json");

  let saved: SavedState = yield* fs.readFileString(filePath).pipe(
    Effect.flatMap(decodeSavedState),
    Effect.catchIf(
      (error) => error._tag === "PlatformError" && error.reason._tag === "NotFound",
      () => Effect.succeed(ORDINARY),
    ),
    Effect.catch((error) =>
      Effect.logWarning("Could not read which machines want a verification code", error).pipe(
        Effect.as<SavedState>({ ...ORDINARY, hosts: [UNKNOWN_HOST] }),
      ),
    ),
  );
  const save = Effect.fnUntraced(function* (changes: Partial<SavedState>) {
    saved = { ...saved, ...changes };
    yield* encodeSavedState(saved).pipe(
      Effect.flatMap((contents) => writeFileStringAtomically({ filePath, contents })),
      Effect.provideService(FileSystem.FileSystem, fs),
      Effect.provideService(Path.Path, path),
      Effect.catch((error) => Effect.logWarning("Could not save the memory window state", error)),
    );
  });

  const eraseCaptures = Effect.gen(function* () {
    const { since } = saved;
    if (since === null || !(yield* fs.exists(environment.browserArtifactsDir))) return;
    for (const name of yield* fs.readDirectory(environment.browserArtifactsDir)) {
      const capture = path.join(environment.browserArtifactsDir, name);
      const { mtime } = yield* fs.stat(capture);
      if (Option.exists(mtime, (written) => written.getTime() >= since)) yield* fs.remove(capture);
    }
  }).pipe(
    Effect.catch((error) => Effect.logError("Could not erase the captures of a window", error)),
  );
  yield* Effect.addFinalizer(() => eraseCaptures);

  const present = yield* Latch.make(true);
  let ownServers: ReadonlySet<string> | null = null;
  let sessions: Electron.Session[] = [];
  let active = false;
  let opened = 0;
  let changing = 0;
  let startPage: string | null = null;

  return {
    openSession: Effect.gen(function* () {
      yield* eraseCaptures;
      active = saved.hosts.length > 0;
      if (!active) {
        if (saved.since !== null) yield* save({ diskErased: false, since: null });
        return undefined;
      }
      if (saved.since === null) yield* save({ since: yield* Clock.currentTimeMillis });
      if (!saved.diskErased) {
        const erased = yield* Effect.result(erase(electron.defaultSession));
        if (erased._tag === "Success") yield* save({ diskErased: true });
        else yield* Effect.logError("Could not erase the window's storage", erased.failure);
      }
      // Without a `persist:` prefix Chromium keeps the whole partition in memory.
      const session = electron.fromPartition(`t3code-memory-${(opened += 1)}`);
      session.setUserAgent(electron.defaultSession.getUserAgent());
      serveAppIn(session);
      session.webRequest.onBeforeRequest({ urls: REMOTE_URLS }, ({ url }, answer) =>
        answer({ cancel: ownServers !== null && !ownServers.has(URL.parse(url)?.host ?? "") }),
      );
      sessions.push(session);
      return session;
    }).pipe(Effect.withSpan("desktop.memoryWindow.openSession")),
    startUrl: (applicationUrl) =>
      startPage === null ? applicationUrl : new URL(startPage, applicationUrl).href,
    untilBack: present.await,
    isChangingWindows: () => changing > 0,
    isActive: () => active,
    eraseFailed: () => active && !saved.diskErased,
    forgetWithWindow: (session) => {
      if (active && !sessions.includes(session)) sessions.push(session);
    },
    appearance: () => saved.appearance,
    keepAppearance: (items) =>
      save({
        appearance: Object.fromEntries(
          Object.entries(items).filter(([key]) => isAppearanceKey(key)),
        ),
      }),
    setHosts: Effect.fn("desktop.memoryWindow.setHosts")(function* ({
      known,
      required,
      notRequired,
    }) {
      const hosts = new Set([...saved.hosts.filter((host) => known.includes(host)), ...required]);
      for (const host of notRequired) hosts.delete(host);
      if (hosts.size !== saved.hosts.length || saved.hosts.some((host) => !hosts.has(host))) {
        yield* save({ hosts: [...hosts] });
      }
      return hosts.size > 0;
    }),
    replaceWindow: Effect.fn("desktop.memoryWindow.replaceWindow")(function* (window, open) {
      changing += 1;
      const old = sessions;
      sessions = [];
      if (Option.isSome(window) && !window.value.isDestroyed()) {
        startPage = threadPage(window.value.webContents.getURL());
        window.value.destroy();
      }
      yield* open.pipe(
        Effect.ensuring(
          Effect.sync(() => {
            changing -= 1;
          }),
        ),
        Effect.ensuring(
          Effect.forEach(old, erase, { discard: true }).pipe(
            Effect.catch((error) => Effect.logError("Could not erase a closed window", error)),
          ),
        ),
      );
    }),
    leave: (servers) => {
      ownServers = servers;
      present.closeUnsafe();
    },
    back: Effect.suspend(() => {
      ownServers = null;
      return present.open;
    }).pipe(Effect.asVoid),
  } satisfies MemoryWindow;
});

export const layerWithSessions = (electron: Parameters<typeof make>[0]) =>
  Layer.effect(MemoryWindow, make(electron));

export const layer = Layer.unwrap(Effect.sync(() => layerWithSessions(Electron.session)));
