/**
 * What a window that stores nothing keeps between two openings. Only looks and sizes belong here:
 * most other keys can quote a conversation, such as drafts, searches and visited pages.
 */
const KEPT_KEYS = new Set([
  "t3code:theme",
  "t3code:theme-follow-system",
  "t3code:theme-appearance-mode",
  "t3code:theme-halves:v1",
  "t3code:themes:v1",
  "t3code:environment-themes:v1",
  "t3code:typography-advanced",
  "chat_thread_sidebar_open",
  "chat_thread_sidebar_width",
  "t3code:preview-panel-width",
  "t3code:pull-request-panel-width",
  "t3code:issue-panel-width",
  "t3code:diff-file-tree-width",
  "t3code.fileExplorerWidth",
]);
/** Followed by an environment id. Without them a server's default theme replaces the chosen one. */
const KEPT_PREFIXES = ["t3code:default-theme-applied:v2:", "t3code:default-appearance-applied:v1:"];

export const isAppearanceKey = (key: string): boolean =>
  KEPT_KEYS.has(key) || KEPT_PREFIXES.some((prefix) => key.startsWith(prefix));
