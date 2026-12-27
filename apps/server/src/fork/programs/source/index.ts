import * as Effect from "effect/Effect";
import type { ProgramSource } from "../ports.ts";
export const make = Effect.sync((): ProgramSource => ({
  sample: Effect.succeed({ coverage: "unsupported" }),
  projectUse: () => Effect.succeed([]),
  end: () => Effect.succeed({ kind: "incomplete", left: null }),
}));
