import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as PayloadSigner from "../auth/PayloadSigner.ts";
import type * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as DeviceLocks from "../fork/verificationCode/DeviceLocks.ts";
import * as SignedLinks from "../fork/verificationCode/SignedLinks.ts";

/** Signs asset and attachment-upload URLs; both share one key. */
export class AssetSigner extends Context.Service<
  AssetSigner,
  SignedLinks.LinkSigner<ServerSecretStore.SecretStoreError>
>()("t3/assets/AssetSigner") {}

// fork hook: links stop opening while the device that asked for them is locked.
export const layer = Layer.effect(
  AssetSigner,
  PayloadSigner.make("asset-access-signing-key").pipe(Effect.flatMap(SignedLinks.make)),
).pipe(Layer.provide(DeviceLocks.layer));
