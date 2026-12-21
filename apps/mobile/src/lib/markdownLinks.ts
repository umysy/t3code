import { fileLinkLabel } from "@t3tools/shared/fileLinks";
import {
  inlineCodeFilePathCandidate,
  normalizeMarkdownLinkDestination,
  parseMarkdownFileLink,
} from "@t3tools/shared/markdownLinks";
import { resolveMarkdownFileIcon } from "@t3tools/shared/markdownFileIcon";
import { parseThreadLinkHref } from "@t3tools/shared/threadLinks";

import type { MARKDOWN_FILE_ICON_SOURCES } from "./markdownFileIcons.generated";

export type MarkdownLinkPresentation =
  | {
      readonly kind: "external";
      readonly href: string;
      readonly host: string;
    }
  | {
      readonly kind: "file";
      readonly href: string;
      readonly icon: MarkdownFileIcon;
      readonly label: string;
      readonly path: string;
      readonly line?: number;
      readonly column?: number;
    }
  | {
      readonly kind: "link";
      readonly href: string | null;
    };

export type MarkdownFileIcon = keyof typeof MARKDOWN_FILE_ICON_SOURCES;

export { resolveMarkdownFileIcon } from "@t3tools/shared/markdownFileIcon";

/** Native link and media APIs have no document scheme to inherit from protocol-relative URLs. */
export function normalizeNativeMarkdownUrl(value: string): string {
  return value.startsWith("//") ? `https:${value}` : value;
}

export function resolveMarkdownLinkPresentation(href: string): MarkdownLinkPresentation {
  const normalized = normalizeMarkdownLinkDestination(href);
  try {
    const parsed = new URL(normalizeNativeMarkdownUrl(normalized));
    if (parsed.protocol === "http:" || parsed.protocol === "https:") {
      return {
        kind: "external",
        href: parsed.toString(),
        host: parsed.hostname,
      };
    }
  } catch {}

  const target = parseMarkdownFileLink(normalized);
  if (target) {
    return {
      kind: "file",
      href: normalized,
      icon: resolveMarkdownFileIcon(target.path),
      label: fileLinkLabel(target, new Map()),
      path: target.path,
      ...(target.line ? { line: target.line } : {}),
      ...(target.column ? { column: target.column } : {}),
    };
  }

  return {
    kind: "link",
    href:
      /^(?:mailto|tel):/i.test(normalized) || parseThreadLinkHref(normalized) !== null
        ? normalized
        : null,
  };
}

export function resolveMarkdownInlineCodePresentation(
  content: string,
): Extract<MarkdownLinkPresentation, { readonly kind: "file" }> | null {
  const candidate = inlineCodeFilePathCandidate(content);
  if (candidate === null) return null;
  const presentation = resolveMarkdownLinkPresentation(candidate);
  return presentation.kind === "file" ? presentation : null;
}

/**
 * Extracts inline markdown link destinations (`[text](dest)`) and autolinks (`<https://...>`)
 * while skipping fenced code blocks, inline code spans, and image embeds (`![alt](src)`).
 * Used to seed native markdown link pill styles on the first render pass.
 */
export function extractMarkdownLinkUrls(markdown: string): ReadonlyArray<string> {
  if (!markdown.includes("(") && !markdown.includes("<")) return [];
  const urls: string[] = [];
  const seen = new Set<string>();
  const add = (raw: string) => {
    const trimmed = raw.trim();
    if (!trimmed || seen.has(trimmed)) return;
    seen.add(trimmed);
    urls.push(trimmed);
  };

  let i = 0;
  const len = markdown.length;
  let atLineStart = true;
  let fenceChar = "";
  let fenceLen = 0;

  while (i < len) {
    const ch = markdown[i]!;

    if (atLineStart) {
      let spaces = 0;
      while (i + spaces < len && markdown[i + spaces] === " " && spaces < 3) spaces++;
      const marker = markdown[i + spaces];
      if (marker === "`" || marker === "~") {
        let run = 0;
        while (markdown[i + spaces + run] === marker) run++;
        if (run >= 3) {
          if (fenceChar === "") {
            fenceChar = marker;
            fenceLen = run;
          } else if (marker === fenceChar && run >= fenceLen) {
            const lineEnd = markdown.indexOf("\n", i + spaces + run);
            const rest = markdown.slice(i + spaces + run, lineEnd === -1 ? len : lineEnd);
            if (rest.trim().length === 0) {
              fenceChar = "";
              fenceLen = 0;
            }
          }
          const nextNewline = markdown.indexOf("\n", i + spaces + run);
          if (nextNewline === -1) break;
          i = nextNewline + 1;
          atLineStart = true;
          continue;
        }
      }
      if (fenceChar !== "") {
        const nextNewline = markdown.indexOf("\n", i);
        if (nextNewline === -1) break;
        i = nextNewline + 1;
        atLineStart = true;
        continue;
      }
      atLineStart = false;
    }

    if (ch === "\n") {
      atLineStart = true;
      i++;
      continue;
    }

    if (ch === "\\") {
      i += 2;
      continue;
    }

    // Inline code span: skip until matching backtick run of identical length.
    if (ch === "`") {
      let ticks = 0;
      while (markdown[i + ticks] === "`") ticks++;
      let j = i + ticks;
      let closed = false;
      while (j < len) {
        if (markdown[j] === "`") {
          let closeTicks = 0;
          while (markdown[j + closeTicks] === "`") closeTicks++;
          if (closeTicks === ticks) {
            i = j + closeTicks;
            closed = true;
            break;
          }
          j += closeTicks;
        } else {
          j++;
        }
      }
      if (!closed) i += ticks;
      continue;
    }

    // Image embed `![alt](src)` — skip the `!` + bracketed alt + destination.
    if (ch === "!" && markdown[i + 1] === "[") {
      i += 2;
      continue;
    }

    // Autolink `<https://...>`, `<http://...>`, `<mailto:...>`.
    if (ch === "<") {
      const close = markdown.indexOf(">", i + 1);
      if (close !== -1) {
        const inner = markdown.slice(i + 1, close);
        if (
          !/[\s<>]/.test(inner) &&
          (/^(?:https?|mailto|tel):/i.test(inner) || /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(inner))
        ) {
          add(inner);
          i = close + 1;
          continue;
        }
      }
      i++;
      continue;
    }

    // Inline link `[label](dest)` (ignore if immediately preceded by unescaped `!`).
    if (ch === "[" && (i === 0 || markdown[i - 1] !== "!")) {
      let depth = 1;
      let j = i + 1;
      while (j < len && depth > 0) {
        const c = markdown[j]!;
        if (c === "\\") {
          j += 2;
          continue;
        }
        if (c === "`") {
          let ticks = 0;
          while (markdown[j + ticks] === "`") ticks++;
          j += ticks;
          while (j < len) {
            if (markdown[j] === "`") {
              let closeTicks = 0;
              while (markdown[j + closeTicks] === "`") closeTicks++;
              j += closeTicks;
              if (closeTicks === ticks) break;
            } else {
              j++;
            }
          }
          continue;
        }
        if (c === "[") depth++;
        else if (c === "]") depth--;
        j++;
      }
      if (depth === 0 && markdown[j] === "(") {
        let destStart = j + 1;
        while (destStart < len && /\s/.test(markdown[destStart]!)) destStart++;
        if (markdown[destStart] === "<") {
          const angleClose = markdown.indexOf(">", destStart + 1);
          if (angleClose !== -1) {
            const closeParen = markdown.indexOf(")", angleClose + 1);
            if (closeParen !== -1) {
              add(markdown.slice(destStart + 1, angleClose));
              i = closeParen + 1;
              continue;
            }
          }
        } else {
          let k = destStart;
          let parenDepth = 0;
          let destEnd = -1;
          while (k < len) {
            const c = markdown[k]!;
            if (c === "\\") {
              k += 2;
              continue;
            }
            if (c === "(") {
              parenDepth++;
            } else if (c === ")") {
              if (parenDepth === 0) {
                destEnd = k;
                break;
              }
              parenDepth--;
            } else if (/\s/.test(c)) {
              destEnd = k;
              break;
            }
            k++;
          }
          if (destEnd > destStart) {
            // Find the closing `)` of the link (skipping optional title).
            let endParen = destEnd;
            while (endParen < len && markdown[endParen] !== ")") {
              if (markdown[endParen] === "\\") {
                endParen += 2;
                continue;
              }
              endParen++;
            }
            if (endParen < len && markdown[endParen] === ")") {
              add(markdown.slice(destStart, destEnd));
              i = endParen + 1;
              continue;
            }
          }
        }
      }
    }

    i++;
  }

  return urls;
}
