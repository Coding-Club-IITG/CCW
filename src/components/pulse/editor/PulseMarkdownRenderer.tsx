"use client";

import ReactMarkdown, { type Components } from "react-markdown";
import rehypeHighlight from "rehype-highlight";
import rehypeKatex from "rehype-katex";
import remarkGfm from "remark-gfm";
import remarkGithubBlockquoteAlert from "remark-github-blockquote-alert";
import remarkMath from "remark-math";
import "highlight.js/styles/github-dark.css";
import "katex/dist/katex.min.css";
import "remark-github-blockquote-alert/alert.css";

import styles from "@/components/blog/MarkdownRenderer.module.scss";
import InlineNotice from "@/components/shared/InlineNotice";
import {
  inspectPulseMarkdown,
  isExternalPulseUrl,
  PULSE_MARKDOWN_MAX_DEPTH,
  PULSE_MARKDOWN_MAX_LENGTH,
  remarkPulseSafePolicy,
  sanitizePulseUrl,
} from "@/lib/pulse/markdownPolicy";

interface PulseMarkdownRendererProps {
  content: string;
  className?: string;
}

const components: Components = {
  a: ({ node: _node, href, children, ...props }) => {
    const safeHref =
      typeof href === "string" ? sanitizePulseUrl(href, "link") : "";
    if (!safeHref) return <span>{children}</span>;
    if (isExternalPulseUrl(safeHref)) {
      return (
        <a
          href={safeHref}
          target="_blank"
          rel="noopener noreferrer nofollow"
          {...props}
        >
          {children}
        </a>
      );
    }
    return (
      <a href={safeHref} {...props}>
        {children}
      </a>
    );
  },
  img: ({ node: _node, src, alt, ...props }) => {
    const safeSrc =
      typeof src === "string" ? sanitizePulseUrl(src, "image") : "";
    if (!safeSrc) return null;
    // eslint-disable-next-line @next/next/no-img-element
    return <img src={safeSrc} alt={alt ?? ""} {...props} />;
  },
};

/**
 * Renders Pulse slide Markdown under the design's safe-Markdown policy:
 * no raw HTML, reviewed MDAST node allowlist, safe link/image URL filtering,
 * external-link `rel` protections, and size/nesting bounds.
 */
export default function PulseMarkdownRenderer({
  content,
  className,
}: PulseMarkdownRendererProps) {
  if (content.length > PULSE_MARKDOWN_MAX_LENGTH) {
    return (
      <InlineNotice tone="error">
        Content exceeds the {PULSE_MARKDOWN_MAX_LENGTH.toLocaleString()}
        -character limit and cannot be rendered.
      </InlineNotice>
    );
  }
  const { maxDepth } = inspectPulseMarkdown(content, { allowEmpty: true });
  if (maxDepth > PULSE_MARKDOWN_MAX_DEPTH) {
    return (
      <InlineNotice tone="error">
        Markdown nesting exceeds the {PULSE_MARKDOWN_MAX_DEPTH}-level limit and
        cannot be rendered.
      </InlineNotice>
    );
  }

  return (
    <div className={`${styles.prose} ${className || ""}`}>
      <ReactMarkdown
        skipHtml
        remarkPlugins={[
          remarkGfm,
          remarkMath,
          remarkGithubBlockquoteAlert,
          remarkPulseSafePolicy,
        ]}
        rehypePlugins={[rehypeHighlight, rehypeKatex]}
        urlTransform={(url, key) =>
          sanitizePulseUrl(url, key === "src" ? "image" : "link")
        }
        components={components}
      >
        {content}
      </ReactMarkdown>
    </div>
  );
}
