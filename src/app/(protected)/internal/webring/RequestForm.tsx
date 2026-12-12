"use client";

import { useState, useTransition } from "react";
import { Copy } from "lucide-react";

import { leaveWebring, submitWebring } from "@/lib/actions/webring";
import { writeClipboardText } from "@/lib/blog/articleReader";
import { WEBRING_HANDLE } from "@/lib/constants";
import { homepageLinks } from "@/lib/webring/ring";

import Button from "@/components/shared/Button";
import InlineNotice from "@/components/shared/InlineNotice";
import { useToast } from "@/components/shared/Toast";
import { useConfirm } from "@/components/shared/useConfirm";
import styles from "@/components/webring/Workspace.module.scss";

export function LeaveButton() {
  const { confirm, confirmDialog } = useConfirm();
  const [busy, start] = useTransition();
  const toast = useToast();
  return (
    <>
      {confirmDialog}
      <Button
        disabled={busy}
        variant="danger"
        onClick={async () => {
          if (
            !(await confirm({
              title: "Leave webring?",
              description:
                "Your site will disappear immediately and any pending update will be cancelled. Your handle and position stay reserved.",
              confirmLabel: "Leave webring",
            }))
          )
            return;
          start(async () => {
            const result = await leaveWebring();
            if (!result.ok) toast.error(result.error.message);
            else toast.success("You left the webring.");
          });
        }}
      >
        Leave webring
      </Button>
    </>
  );
}

export default function RequestForm({
  reserved,
  current,
  pending,
  initialHandle,
  initialUrl,
}: {
  reserved?: string;
  current: boolean;
  pending: boolean;
  initialHandle: string;
  initialUrl: string;
}) {
  const [handle, setHandle] = useState(reserved ?? initialHandle);
  const [busy, start] = useTransition();
  const [error, setError] = useState("");
  const toast = useToast();
  return (
    <div className={styles.columns}>
      {!pending && (
        <form
          className={styles.panel}
          onSubmit={(event) => {
            event.preventDefault();
            const url = String(new FormData(event.currentTarget).get("url"));
            setError("");
            start(async () => {
              const result = await submitWebring({ handle, url });
              if (result.ok) toast.success("Site submitted for review.");
              else setError(result.error.message);
            });
          }}
        >
          <h2>
            {current
              ? "Change website URL"
              : reserved
                ? "Rejoin the ring"
                : "Submit your site"}
          </h2>
          <label>
            Website URL
            <input
              type="url"
              name="url"
              maxLength={2048}
              defaultValue={initialUrl}
              placeholder="https://example.com"
              required
            />
          </label>
          <label>
            {reserved ? "Permanent handle" : "Preferred handle"}
            <input
              value={handle}
              maxLength={32}
              readOnly={!!reserved}
              onChange={(event) => setHandle(event.target.value.toLowerCase())}
              required
              placeholder="your-handle"
              autoCapitalize="none"
            />
          </label>
          {!reserved && (
            <p>
              <small>
                Start with a letter or digit. Use lowercase letters, digits,
                hyphens or underscores. Your handle becomes permanent on
                approval.
              </small>
            </p>
          )}
          <p>An administrator will review your homepage before it goes live.</p>
          {error && <InlineNotice tone="error">{error}</InlineNotice>}
          <Button type="submit" variant="primary" disabled={busy}>
            {busy ? "Submitting…" : "Submit for review"}
          </Button>
        </form>
      )}
      <section className={styles.panel}>
        <h2>Homepage links</h2>
        <p>
          Place the first three links on your main page so visitors can continue
          around the ring. Random is optional.
        </p>
        <ul className={styles.links}>
          {homepageLinks(handle || "your-handle").map((link) => (
            <li key={link.label}>
              <div>
                {link.label}
                {link.optional ? " (optional)" : ""}
                <code>{link.href}</code>
              </div>
              <Button
                iconOnly
                aria-label={"Copy " + link.label}
                disabled={link.directional && !WEBRING_HANDLE.test(handle)}
                onClick={async () => {
                  try {
                    await writeClipboardText(link.href, navigator.clipboard);
                    toast.success("Link copied.");
                  } catch {
                    toast.error("Select and copy the link manually.");
                  }
                }}
              >
                <Copy size={14} />
              </Button>
            </li>
          ))}
        </ul>
      </section>
    </div>
  );
}
