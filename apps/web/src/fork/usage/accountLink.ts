import { randomUUID } from "../../lib/utils";

// Account keys can contain email addresses. Keep the most recent destination in this tab.
let current: { ref: string; key: string } | undefined;
export function accountLink(key: string) {
  current = { ref: randomUUID(), key };
  return current.ref;
}
export function resolveAccountLink(ref: string | undefined) {
  return current && ref === current.ref ? current.key : ref;
}
