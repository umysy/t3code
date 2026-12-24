import { msg } from "gt-react";

import type { MessageResolver } from "~/i18n/messages";
import { isMemoryWindow } from "./bridge";

/** What a system notification may say, as the system keeps it on disk. */
export const systemNotificationText = (
  m: MessageResolver,
  title: string,
  body: string,
): { readonly title: string; readonly body: string } =>
  isMemoryWindow() ? { title: m(msg("A thread needs your attention")), body: "" } : { title, body };
