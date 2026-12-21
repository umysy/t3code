import { describe, expect, it } from "vite-plus/test";

import { extractMarkdownLinkUrls, resolveMarkdownLinkPresentation } from "./markdownLinks";

describe("resolveMarkdownLinkPresentation", () => {
  it.each([
    ["file:///Users/julius/project/src/main.ts#L42C7", "/Users/julius/project/src/main.ts"],
  ])("preserves the file URL path and position for %s", (href, path) => {
    expect(resolveMarkdownLinkPresentation(href)).toEqual({
      kind: "file",
      href,
      icon: "typescript",
      label: "main.ts · L42:C7",
      path,
      line: 42,
      column: 7,
    });
  });

  it("recognizes relative source paths and bare filenames", () => {
    expect(resolveMarkdownLinkPresentation("apps/mobile/src/index.ts:10")).toEqual({
      kind: "file",
      href: "apps/mobile/src/index.ts:10",
      icon: "typescript",
      label: "index.ts · L10",
      path: "apps/mobile/src/index.ts",
      line: 10,
    });
    expect(resolveMarkdownLinkPresentation("AGENTS.md")).toEqual({
      kind: "file",
      href: "AGENTS.md",
      icon: "agents",
      label: "AGENTS.md",
      path: "AGENTS.md",
    });
    expect(resolveMarkdownLinkPresentation("package.json")).toEqual({
      kind: "file",
      href: "package.json",
      icon: "npm",
      label: "package.json",
      path: "package.json",
    });
  });
});

describe("extractMarkdownLinkUrls", () => {
  it("extracts inline markdown links and autolinks while ignoring code spans and fenced code", () => {
    const md = [
      "Sample 40 files:",
      "- [report.pdf](/tmp/sample/report.pdf)",
      "- [photo.png](</tmp/sample/my photo.png>)",
      '- [clip.mp4](/tmp/sample/clip.mp4 "Demo")',
      "- <https://example.com/docs>",
      "- Ignore `[not-a-link](/tmp/code.ts)` and ![img](/tmp/embed.png)",
      "```ts",
      "// [fenced](/tmp/fenced.ts)",
      "```",
    ].join("\n");
    expect(extractMarkdownLinkUrls(md)).toEqual([
      "/tmp/sample/report.pdf",
      "/tmp/sample/my photo.png",
      "/tmp/sample/clip.mp4",
      "https://example.com/docs",
    ]);
  });
});
