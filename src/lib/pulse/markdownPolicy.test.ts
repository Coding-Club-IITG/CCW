import { fromMarkdown } from "mdast-util-from-markdown";
import { describe, expect, it } from "vitest";

import {
  isSafePulseUrl,
  PULSE_MARKDOWN_MAX_DEPTH,
  PULSE_MARKDOWN_MAX_LENGTH,
  remarkPulseSafePolicy,
  sanitizePulseUrl,
  validatePulseMarkdown,
} from "@/lib/pulse/markdownPolicy";

describe("isSafePulseUrl / sanitizePulseUrl", () => {
  it("allows https, http, mailto, anchors, and internal slash paths", () => {
    for (const url of [
      "https://example.com/docs",
      "http://localhost:3000/pulse",
      "mailto:club@iitg.ac.in",
      "#section-1",
      "/uploads/pulse/diagram.png",
    ]) {
      expect(isSafePulseUrl(url, "link")).toBe(true);
      expect(sanitizePulseUrl(url, "link")).toBe(url);
    }
    expect(isSafePulseUrl("/uploads/pulse/diagram.png", "image")).toBe(true);
    expect(isSafePulseUrl("https://cdn.example.com/img.png", "image")).toBe(
      true,
    );
  });

  it("rejects unsafe protocols, credentials, anchors on images, and local paths", () => {
    for (const url of [
      "",
      "   ",
      "javascript:alert(1)",
      "java\tscript:alert(1)",
      "data:text/html,<script>alert(1)</script>",
      "file:///etc/passwd",
      "blob:https://example.com/123",
      "vbscript:msgbox(1)",
      "//evil.example/payload.js",
      "/\\evil.example",
      "C:\\Users\\secret.txt",
      "\\\\fileserver\\share\\doc.pdf",
      "https://user:pass@example.com/private",
    ]) {
      expect(isSafePulseUrl(url, "link")).toBe(false);
      expect(sanitizePulseUrl(url, "link")).toBe("");
    }
    expect(isSafePulseUrl("mailto:club@iitg.ac.in", "image")).toBe(false);
    expect(isSafePulseUrl("#anchor", "image")).toBe(false);
  });
});

describe("validatePulseMarkdown", () => {
  it("accepts safe markdown with links, images, lists, code, and math", () => {
    const md =
      "# Title\n\n- Item [link](https://example.com)\n- ![diagram](/img.png)\n\n```ts\nconst x = 1;\n```\n\n$a^2 + b^2 = c^2$";
    expect(validatePulseMarkdown(md)).toEqual([]);
  });

  it("rejects empty content unless allowEmpty is set", () => {
    expect(validatePulseMarkdown("   ")).toEqual(["Add some content."]);
    expect(validatePulseMarkdown("   ", { allowEmpty: true })).toEqual([]);
  });

  it("rejects oversized markdown and overly deep nesting", () => {
    expect(
      validatePulseMarkdown("a".repeat(PULSE_MARKDOWN_MAX_LENGTH + 1)),
    ).toHaveLength(1);
    const deep = `${"> ".repeat(PULSE_MARKDOWN_MAX_DEPTH + 2)}deep`;
    expect(validatePulseMarkdown(deep)[0]).toMatch(/nesting/i);
  });

  it("rejects unsafe link and image URLs", () => {
    expect(validatePulseMarkdown("[click](javascript:alert(1))")[0]).toMatch(
      /Links must use/,
    );
    expect(
      validatePulseMarkdown("![img](data:image/png;base64,AAAA)")[0],
    ).toMatch(/Images must use/);
    expect(
      validatePulseMarkdown("[ref]: file:///etc/passwd\n\n[ref]")[0],
    ).toMatch(/Links must use/);
  });
});

describe("remarkPulseSafePolicy", () => {
  it("strips raw HTML nodes while keeping allowed markdown nodes", () => {
    const tree = fromMarkdown(
      "# Heading\n\n<script>alert(1)</script>\n\nParagraph with **bold**.",
    );
    remarkPulseSafePolicy()(tree as never);
    const types = tree.children.map((node) => node.type);
    expect(types).toEqual(["heading", "paragraph"]);
  });
});
