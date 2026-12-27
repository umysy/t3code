import type { EnvironmentConnectionPresentation } from "@t3tools/client-runtime/connection";
import type { EnvironmentCatalogState } from "@t3tools/client-runtime/state/connections";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { expect, it } from "vite-plus/test";

import { readCodeHosts } from "./codeHosts.logic";

const [locked, unlocked, open, away] = ["locked", "unlocked", "open", "away"].map((id) =>
  EnvironmentId.make(id),
) as [EnvironmentId, EnvironmentId, EnvironmentId, EnvironmentId];

const shows = (
  phase: EnvironmentConnectionPresentation["phase"],
  more: Partial<EnvironmentConnectionPresentation> = {},
) => ({ connection: { phase, error: null, traceId: null, ...more } });

it("reports only the machines whose answer is known", () => {
  const presentations = new Map([
    [locked, shows("error", { locked: true })],
    [unlocked, shows("connected")],
    [open, shows("connected")],
    [away, shows("reconnecting")],
  ]);
  const catalog = {
    isReady: true,
    entries: new Map([...presentations.keys()].map((id) => [id, {}])),
  } as unknown as EnvironmentCatalogState;
  const holdsPass = (id: EnvironmentId) => id === unlocked;

  expect(readCodeHosts(catalog, presentations, holdsPass)).toEqual({
    known: [locked, unlocked, open, away],
    required: [locked, unlocked],
    notRequired: [open],
  });
  expect(readCodeHosts({ ...catalog, isReady: false }, presentations, holdsPass)).toBeNull();
});
