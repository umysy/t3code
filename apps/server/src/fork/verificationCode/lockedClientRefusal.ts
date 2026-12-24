import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as HttpServerResponse from "effect/http/HttpServerResponse";

export const VERIFICATION_CODE_REQUIRED = "verification_code_required";

/**
 * Answers an outside agent or a linked environment that must enter a code, which neither can.
 * 403, not 401: signing in again would not let it in.
 */
export const lockedClientRefusal = HttpServerResponse.jsonUnsafe(
  {
    error: VERIFICATION_CODE_REQUIRED,
    message:
      "This T3 Code environment requires a verification code. Open T3 Code on that machine and set this client to “No code needed”.",
  },
  { status: 403, headers: { "cache-control": "no-store" } },
);

/** What a linked environment that answered with the refusal needs from the user. */
export const lockedLinkMessage = (label: string) =>
  `${label} requires a verification code, which a link cannot enter. On ${label}, set this link to “No code needed” in T3 Code's Settings → Sharing & access.`;

const isRefusalBody = Schema.is(
  Schema.Struct({ error: Schema.Literal(VERIFICATION_CODE_REQUIRED) }),
);
export const isLockedClientRefusal = (response: HttpClientResponse.HttpClientResponse) =>
  response.json.pipe(
    Effect.map(isRefusalBody),
    Effect.orElseSucceed(() => false),
  );
