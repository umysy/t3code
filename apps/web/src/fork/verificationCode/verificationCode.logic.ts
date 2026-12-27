import type { VerificationCodeDevice } from "@t3tools/contracts/fork/verificationCode";

const ISSUER = "T3 Code";

/** What an authenticator app reads from the QR code. It lists the entry under the host's name. */
export function authenticatorUri(host: string, secret: string): string {
  const label = `${encodeURIComponent(ISSUER)}:${encodeURIComponent(host)}`;
  const issuer = encodeURIComponent(ISSUER);
  return `otpauth://totp/${label}?secret=${secret}&issuer=${issuer}&algorithm=SHA1&digits=6&period=30`;
}

/** Groups of four, as authenticator apps show and accept keys. */
export const readableKey = (secret: string): string => secret.match(/.{1,4}/gu)?.join(" ") ?? "";

/** A code as typed or pasted: people copy it with a space in the middle. */
export const codeDigits = (typed: string): string => typed.replace(/\D/gu, "").slice(0, 6);

export const deviceDetails = ({ client }: VerificationCodeDevice): string =>
  [client?.os, client?.browser, client?.ipAddress].filter(Boolean).join(" · ");

const isHandheld = ({ client }: VerificationCodeDevice) =>
  client?.deviceType === "mobile" || client?.deviceType === "tablet";

/** Only a suggestion for the person who turns codes on: a device can claim to be anything. */
export const needsCodeByDefault = (device: VerificationCodeDevice): boolean => !isHandheld(device);

/** Why "Code required" keeps a device out for good, or null for one that can enter a code. */
export const cannotEnterCode = (device: VerificationCodeDevice): "agents" | "mobile-app" | null =>
  device.linkedEnvironment ? "agents" : isHandheld(device) ? "mobile-app" : null;
