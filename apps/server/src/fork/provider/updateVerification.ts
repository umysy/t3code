import type { ServerProvider } from "@t3tools/contracts/server";

export function failedVerification(verifiedProviders: ReadonlyArray<ServerProvider>) {
  return (verifiedProviders.length === 0 ||
                verifiedProviders.some(
                  (p) =>
                    p.status === "error" ||
                    !(p.installedVersion === undefined ? p.version : p.installedVersion),
                ));
}
