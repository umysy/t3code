import { ProgramError } from "@t3tools/contracts/programs";
import * as Effect from "effect/Effect";
import type { Dependencies } from "../ports.ts";
export const make = Effect.sync(
  (): Dependencies["investigate"] => () =>
    Effect.fail(new ProgramError({ code: "unsupported", message: "Investigation unavailable." })),
);
