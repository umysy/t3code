import type { AttachmentCreateUploadUrlInput } from "@t3tools/contracts/assets";
import { expect, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";

import * as AssetSigner from "../../assets/AssetSigner.ts";
import {
  ATTACHMENT_UPLOAD_ROUTE_PREFIX,
  issueAttachmentUploadUrl,
  validateAttachmentUploadToken,
} from "../../assets/AttachmentUpload.ts";
import type * as EnvironmentAuth from "../../auth/EnvironmentAuth.ts";
import * as VerificationCode from "./VerificationCode.ts";
import {
  authenticatorCode,
  layer,
  officePc,
  pairDevice,
  phone,
  requireCodes,
} from "./verificationCode.testkit.ts";

const upload: AttachmentCreateUploadUrlInput = {
  name: "screenshot.png",
  mimeType: "image/png",
  sizeBytes: 6,
};
const issue = Effect.map(issueAttachmentUploadUrl(upload), ({ relativeUrl }) =>
  relativeUrl.slice(`${ATTACHMENT_UPLOAD_ROUTE_PREFIX}/`.length),
);
const issueFor = (session: EnvironmentAuth.AuthenticatedSession) =>
  Effect.gen(function* () {
    const signer = yield* AssetSigner.AssetSigner;
    return yield* issue.pipe(
      Effect.provideService(
        AssetSigner.AssetSigner,
        signer.ownedBy({ ...session, proofKeyThumbprint: session.proofKeyThumbprint }),
      ),
    );
  });
const opens = (link: string) =>
  Effect.map(validateAttachmentUploadToken(link), (claims) => claims !== null);

it.effect("a link opens only while the device that asked for it may use this environment", () =>
  Effect.gen(function* () {
    const service = yield* VerificationCode.VerificationCode;
    const early = yield* pairDevice(officePc);
    const beforeCodes = yield* issueFor(yield* early.get());
    expect(yield* opens(beforeCodes)).toBe(true);

    const { host, secret } = yield* requireCodes();
    expect(yield* opens(beforeCodes)).toBe(false);
    // Agents here hand out links on their own account.
    expect(yield* opens(yield* issue)).toBe(true);
    expect(yield* opens(yield* issueFor(host.session))).toBe(true);

    const exempt = yield* pairDevice(phone, "cookie");
    yield* service.setCodeRequired(host, exempt.id, false);
    const fromPhone = yield* issueFor(yield* exempt.get());
    expect(yield* opens(fromPhone)).toBe(true);
    yield* service.setCodeRequired(host, exempt.id, true);
    expect(yield* opens(fromPhone)).toBe(false);

    yield* TestClock.adjust("1 minute");
    const code = authenticatorCode(secret, (yield* DateTime.now).epochMilliseconds);
    const { token } = (yield* early.unlock(code)).session;
    const whileUnlocked = yield* issueFor(yield* early.get(token));
    expect(yield* opens(whileUnlocked)).toBe(true);
    // It never connected, so the device locks again.
    yield* TestClock.adjust("1 minute");
    expect(yield* opens(whileUnlocked)).toBe(false);

    // The desktop app recognizes links by this shape.
    expect(whileUnlocked).toMatch(/^[\w-]+\.[\w-]{43}$/);
  }).pipe(Effect.provide(AssetSigner.layer.pipe(Layer.provideMerge(layer())))),
);
