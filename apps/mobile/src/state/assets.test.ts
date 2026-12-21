import {
  AuthFilesystemReadScope,
  EnvironmentId,
  ThreadId,
  type AuthSessionState,
} from "@t3tools/contracts";
import { AsyncResult } from "effect/reactivity";
import { beforeEach, expect, it, vi } from "vite-plus/test";

const state = vi.hoisted(() => ({
  session: null as Pick<AuthSessionState, "authenticated" | "scopes"> | null,
  phase: "connected" as "connected" | "offline",
  assetAtom: {},
  mint: vi.fn(),
  assetQuery: vi.fn(),
  executeQuery: vi.fn(),
  preparedConnectionAtom: { _tag: "prepared" } as unknown,
  sessionGenerationAtom: { _tag: "gen" } as unknown,
  sessionGeneration: 1,
  cachedAssetResult: null as unknown,
  httpBaseUrl: "https://host.test" as string | null,
}));

vi.mock("react", () => ({ useCallback: <A>(callback: A) => callback }));
vi.mock("@effect/atom-react", () => ({
  useAtomMount: () => undefined,
  useAtomSubscribe: () => undefined,
  useAtomValue: (atom: unknown) =>
    atom === state.assetAtom
      ? AsyncResult.success({ relativeUrl: "/api/assets/image.png", expiresAt: 1 })
      : AsyncResult.initial(false),
}));
vi.mock("./session", () => ({
  environmentSession: {
    sessionStateAtom: () => ({}),
    preparedConnectionValueAtom: () => state.preparedConnectionAtom,
  },
  usePreparedConnection: () => ({ _tag: "Some", value: { httpBaseUrl: "https://host.test" } }),
}));
vi.mock("./presentation", () => ({
  useEnvironmentPresentation: () => ({
    isReady: true,
    presentation: { connection: { phase: state.phase, error: null } },
  }),
}));
vi.mock("./query", () => ({
  useEnvironmentQuery: () => ({ data: state.session, error: null }),
}));
vi.mock("./projectClones", () => ({ environmentProjectCloneListAtom: () => null }));
vi.mock("../connection/runtime", () => ({ connectionAtomRuntime: {} }));
vi.mock("../connection/catalog", () => ({
  environmentCatalog: { sessionGenerationAtom: () => state.sessionGenerationAtom },
}));
vi.mock("./atom-registry", () => ({
  appAtomRegistry: {
    get: (atom: unknown) => {
      if (atom === state.preparedConnectionAtom) {
        return state.httpBaseUrl === null
          ? { _tag: "None" }
          : { _tag: "Some", value: { httpBaseUrl: state.httpBaseUrl } };
      }
      if (atom === state.sessionGenerationAtom) return state.sessionGeneration;
      if (atom === state.assetAtom) return state.cachedAssetResult;
      return undefined;
    },
  },
}));
vi.mock("@t3tools/client-runtime/state/assets", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@t3tools/client-runtime/state/assets")>()),
  createAssetEnvironmentAtoms: () => ({ createUrl: state.assetQuery }),
}));
vi.mock("@t3tools/client-runtime/state/runtime", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@t3tools/client-runtime/state/runtime")>()),
  executeAtomQuery: state.executeQuery,
}));
vi.mock("./use-atom-query-runner", () => ({ useAtomQueryRunner: () => state.mint }));
vi.mock("gt-react-native", async (importOriginal) => {
  const gt = await importOriginal<typeof import("gt-react-native")>();
  return { ...gt, useMessages: () => gt.mFallback };
});

import { resolveAssetUrl, useAssetUrlState } from "./assets";

const environmentId = EnvironmentId.make("asset-environment");
const threadId = ThreadId.make("asset-thread");
const resource = { _tag: "media-file", threadId, path: "/repo/image.png" } as const;

beforeEach(() => {
  state.session = null;
  state.phase = "connected";
  state.sessionGeneration = 1;
  state.httpBaseUrl = "https://host.test";
  state.cachedAssetResult = AsyncResult.initial(false);
  state.executeQuery.mockReset();
  state.assetQuery.mockReset().mockReturnValue(state.assetAtom);
  state.mint
    .mockReset()
    .mockResolvedValue(AsyncResult.success({ relativeUrl: "/api/assets/image.png", expiresAt: 1 }));
});

it.each(["workspace-file"] as const)("keeps %s loading until its file grant resolves", (_tag) => {
  expect(useAssetUrlState(environmentId, { ...resource, _tag })).toEqual({ _tag: "Loading" });
  expect(state.assetQuery).not.toHaveBeenCalled();

  state.session = { authenticated: true, scopes: [AuthFilesystemReadScope] };
  expect(useAssetUrlState(environmentId, { ...resource, _tag })).toEqual({
    _tag: "Success",
    expiresAt: 1,
    url: "https://host.test/api/assets/image.png",
  });
});

it("hides host assets with a denied grant while preserving attachments", () => {
  state.session = { authenticated: true, scopes: [] };
  expect(useAssetUrlState(environmentId, resource)).toEqual({
    _tag: "Failure",
    reason: "missing-file-access",
  });
  expect(state.assetQuery).not.toHaveBeenCalled();
  expect(useAssetUrlState(environmentId, { _tag: "attachment", attachmentId: "upload" })).toEqual({
    _tag: "Success",
    expiresAt: 1,
    url: "https://host.test/api/assets/image.png",
  });
});

it("reuses a valid session-current cached URL and rejects it after reconnect or forceRefresh", async () => {
  const fixedNow = 1_800_000_000_000;
  using _now = vi.spyOn(Date, "now").mockReturnValue(fixedNow);
  const validResult = AsyncResult.success({
    relativeUrl: "/api/assets/cached/doc.pdf",
    expiresAt: fixedNow + 30 * 60_000,
  });
  state.cachedAssetResult = validResult;
  const freshResult = AsyncResult.success({
    relativeUrl: "/api/assets/fresh/doc.pdf",
    expiresAt: fixedNow + 60 * 60_000,
  });
  state.executeQuery.mockResolvedValue(freshResult);

  // First call hits valid cache with zero RPCs.
  await expect(resolveAssetUrl(environmentId, resource)).resolves.toBe(
    "https://host.test/api/assets/cached/doc.pdf",
  );
  expect(state.executeQuery).not.toHaveBeenCalled();

  // After a reconnect increments sessionGeneration, the old cached value is rejected and re-minted.
  state.sessionGeneration = 2;
  await expect(resolveAssetUrl(environmentId, resource)).resolves.toBe(
    "https://host.test/api/assets/fresh/doc.pdf",
  );
  expect(state.executeQuery).toHaveBeenCalledTimes(1);

  // forceRefresh always mints fresh even on the same session generation.
  state.cachedAssetResult = freshResult;
  await expect(
    resolveAssetUrl(environmentId, resource, undefined, { forceRefresh: true }),
  ).resolves.toBe("https://host.test/api/assets/fresh/doc.pdf");
  expect(state.executeQuery).toHaveBeenCalledTimes(2);
});
