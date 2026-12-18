import { fromMarkdown } from "mdast-util-from-markdown";

/**
 * Safe Markdown policy for Pulse slides (design doc §10.10):
 * - No raw HTML parsing or rendering.
 * - Reviewed allowlist of MDAST node types.
 * - Safe URL policy rejecting executable/local/credential-bearing URLs.
 * - Content-size and AST nesting-depth bounds shared by validation and preview.
 */

export const PULSE_MARKDOWN_MAX_LENGTH = 20_000;
export const PULSE_MARKDOWN_MAX_DEPTH = 16;

export const PULSE_ALLOWED_MDAST_NODE_TYPES: ReadonlySet<string> = new Set([
  "root",
  "paragraph",
  "text",
  "heading",
  "blockquote",
  "list",
  "listItem",
  "code",
  "inlineCode",
  "emphasis",
  "strong",
  "delete",
  "thematicBreak",
  "break",
  "link",
  "image",
  "table",
  "tableRow",
  "tableCell",
  "math",
  "inlineMath",
  "definition",
  "linkReference",
  "imageReference",
  "footnoteDefinition",
  "footnoteReference",
]);

interface MdastNode {
  type?: string;
  url?: string;
  children?: MdastNode[];
}

const CONTROL_CHARS = /[\u0000-\u001F\u007F]/;
const WINDOWS_DRIVE = /^[a-zA-Z]:[\\/]/;
const HAS_SCHEME = /^[a-zA-Z][a-zA-Z0-9+.-]*:/;

/** Returns true when `rawUrl` is a safe internal reference or approved external link/asset. */
export function isSafePulseUrl(
  rawUrl: string,
  kind: "link" | "image" = "link",
): boolean {
  const url = rawUrl.trim();
  if (!url || CONTROL_CHARS.test(url)) return false;
  if (
    WINDOWS_DRIVE.test(url) ||
    url.startsWith("\\") ||
    url.startsWith("//") ||
    url.startsWith("/\\")
  )
    return false;

  if (url.startsWith("#")) return kind === "link";
  if (url.startsWith("/")) return !url.includes("\\");

  if (!HAS_SCHEME.test(url)) return false;
  try {
    const parsed = new URL(url);
    if (parsed.username !== "" || parsed.password !== "") return false;
    if (kind === "image")
      return parsed.protocol === "https:" || parsed.protocol === "http:";
    return (
      parsed.protocol === "https:" ||
      parsed.protocol === "http:" ||
      parsed.protocol === "mailto:"
    );
  } catch {
    return false;
  }
}

/** Sanitizes a URL for `react-markdown`'s `urlTransform`; unsafe URLs become `""`. */
export function sanitizePulseUrl(
  rawUrl: string,
  kind: "link" | "image" = "link",
): string {
  return isSafePulseUrl(rawUrl, kind) ? rawUrl.trim() : "";
}

export function isExternalPulseUrl(rawUrl: string): boolean {
  const trimmed = rawUrl.trim();
  return /^https?:\/\//i.test(trimmed);
}

export interface MarkdownInspection {
  errors: string[];
  maxDepth: number;
}

function measureAndCheck(
  node: MdastNode,
  depth: number,
  state: { maxDepth: number; unsafeLink: boolean; unsafeImage: boolean },
) {
  if (depth > state.maxDepth) state.maxDepth = depth;
  if (
    (node.type === "link" || node.type === "definition") &&
    typeof node.url === "string"
  ) {
    if (!isSafePulseUrl(node.url, "link")) state.unsafeLink = true;
  }
  if (node.type === "image" && typeof node.url === "string") {
    if (!isSafePulseUrl(node.url, "image")) state.unsafeImage = true;
  }
  if (!Array.isArray(node.children)) return;
  for (const child of node.children) {
    measureAndCheck(child, depth + 1, state);
  }
}

/** Inspects Markdown against size, nesting depth, and safe URL rules. */
export function inspectPulseMarkdown(
  markdown: string,
  options: { allowEmpty?: boolean } = {},
): MarkdownInspection {
  const errors: string[] = [];
  if (!options.allowEmpty && markdown.trim().length === 0) {
    errors.push("Add some content.");
  }
  if (markdown.length > PULSE_MARKDOWN_MAX_LENGTH) {
    errors.push(
      `Content can be at most ${PULSE_MARKDOWN_MAX_LENGTH.toLocaleString()} characters.`,
    );
  }
  const tree = fromMarkdown(markdown) as MdastNode;
  const state = { maxDepth: 1, unsafeLink: false, unsafeImage: false };
  measureAndCheck(tree, 1, state);
  if (state.maxDepth > PULSE_MARKDOWN_MAX_DEPTH) {
    errors.push(
      `Markdown nesting is too deep (maximum ${PULSE_MARKDOWN_MAX_DEPTH} levels).`,
    );
  }
  if (state.unsafeLink) {
    errors.push(
      "Links must use https, http, mailto, or an internal / path without credentials.",
    );
  }
  if (state.unsafeImage) {
    errors.push(
      "Images must use https, http, or an internal / path without credentials.",
    );
  }
  return { errors, maxDepth: state.maxDepth };
}

export function validatePulseMarkdown(
  markdown: string,
  options: { allowEmpty?: boolean } = {},
): string[] {
  return inspectPulseMarkdown(markdown, options).errors;
}

function filterAllowedNodes(node: MdastNode): void {
  if (!Array.isArray(node.children)) return;
  node.children = node.children.filter(
    (child) =>
      typeof child.type === "string" &&
      PULSE_ALLOWED_MDAST_NODE_TYPES.has(child.type),
  );
  for (const child of node.children) {
    filterAllowedNodes(child);
  }
}

/** Remark plugin stripping any MDAST node outside the reviewed Pulse allowlist. */
export function remarkPulseSafePolicy() {
  return (tree: MdastNode) => {
    filterAllowedNodes(tree);
  };
}
