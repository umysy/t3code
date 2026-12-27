import * as Effect from "effect/Effect";
import { memoryStore } from "../memory.ts";
export const make = Effect.sync(memoryStore);
