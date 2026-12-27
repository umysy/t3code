import { AuthSessionId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import type * as PayloadSigner from "../../auth/PayloadSigner.ts";
import { base64UrlDecodeUtf8 } from "../../auth/utils.ts";
import * as DeviceLocks from "./DeviceLocks.ts";

const Owner = Schema.Struct({
  sessionId: AuthSessionId,
  subject: Schema.String,
  key: Schema.optionalKey(Schema.String),
});
const decodeOwned = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ owner: Schema.optionalKey(Owner) })),
);

/**
 * Signs links, which open without a credential, so that they need to know whose they are: a link
 * stops opening while the device that asked for it is locked.
 */
export interface LinkSigner<E> extends PayloadSigner.PayloadSigner<E> {
  /** Names the owner in the JSON claims of a link. This environment's own links have none. */
  readonly nameOwner: (claims: string) => string;
  readonly ownedBy: (caller: DeviceLocks.PairedCaller) => LinkSigner<E>;
}

export const make = Effect.fnUntraced(function* <E>(signer: PayloadSigner.PayloadSigner<E>) {
  const locks = yield* DeviceLocks.DeviceLocks;

  const isOwnerAdmitted = (payload: string) =>
    Option.match(decodeOwned(base64UrlDecodeUtf8(payload)), {
      onNone: () => Effect.succeed(false),
      onSome: ({ owner }) =>
        owner === undefined
          ? Effect.succeed(true)
          : locks.lockOf({ ...owner, proofKeyThumbprint: owner.key }).pipe(
              Effect.map((lock) => lock === undefined),
              Effect.orElseSucceed(() => false),
            ),
    });

  const links = (nameOwner: LinkSigner<E>["nameOwner"]): LinkSigner<E> => ({
    sign: signer.sign,
    // Untraced: every image and media range request verifies its link.
    verify: Effect.fnUntraced(function* (payload, signature) {
      return (yield* signer.verify(payload, signature)) && (yield* isOwnerAdmitted(payload));
    }),
    nameOwner,
    ownedBy: ({ sessionId, subject, proofKeyThumbprint: key }) =>
      links((claims) =>
        JSON.stringify({
          ...JSON.parse(claims),
          owner: { sessionId, subject, ...(key === undefined ? {} : { key }) },
        }),
      ),
  });
  return links((claims) => claims);
});
