import { computeDpopJwkThumbprint, DpopPublicJwk } from "@t3tools/shared/dpop";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import type { BrowserDpopKey } from "~/cloud/dpop";
import { memoryWindowBridge } from "./bridge";

class DeviceKeyError extends Schema.TaggedError<DeviceKeyError>()("DeviceKeyError", {
  operation: Schema.Literals(["read", "write"]),
  cause: Schema.Defect(),
}) {}

const DeviceKey = Schema.fromJsonString(
  Schema.Struct({ ...DpopPublicJwk.fields, d: Schema.String }),
);
const decodeDeviceKey = Schema.decodeEffect(DeviceKey);
const encodeDeviceKey = Schema.encodeUnknownEffect(DeviceKey);

const attempt = <A>(operation: DeviceKeyError["operation"], run: () => Promise<A>) =>
  Effect.tryPromise({ try: run, catch: (cause) => new DeviceKeyError({ operation, cause }) });

/** The key the desktop app keeps for its windows. Null in browsers, and for keys of older versions. */
export const readDeviceKey = Effect.gen(function* () {
  const bridge = memoryWindowBridge();
  if (bridge === undefined) return null;
  const saved = yield* attempt("read", () => bridge.getDeviceKey());
  if (saved === null) return null;
  const { d, ...publicJwk } = yield* decodeDeviceKey(saved);
  const privateKey = yield* attempt("read", () =>
    crypto.subtle.importKey(
      "jwk",
      { ...publicJwk, d },
      { name: "ECDSA", namedCurve: "P-256" },
      false,
      ["sign"],
    ),
  );
  return {
    privateKey,
    publicJwk,
    thumbprint: computeDpopJwkThumbprint(publicJwk),
  } satisfies BrowserDpopKey;
});

/** Hands a new key to the desktop app, as it cannot be exported later. */
export const keepDeviceKey = Effect.fn("deviceKey.keep")(
  function* (privateJwk: JsonWebKey) {
    const bridge = memoryWindowBridge();
    if (bridge === undefined) return;
    const key = yield* encodeDeviceKey(privateJwk);
    yield* attempt("write", () => bridge.setDeviceKey(key));
  },
  Effect.catch((error) => Effect.logWarning("Could not keep this device's key", error)),
);
