"use client";

import { useState, useTransition } from "react";

import { reviewWebring } from "@/lib/actions/webring";
import { getDisplayName } from "@/lib/users/identity";
import type { PublicTeamMember } from "@/lib/users/team";
import { homepageLinks } from "@/lib/webring/ring";

import MemberSheet from "@/components/public/MemberSheet";
import Button from "@/components/shared/Button";
import { useToast } from "@/components/shared/Toast";
import UserAvatar from "@/components/shared/UserAvatar";
import styles from "@/components/webring/Workspace.module.scss";

export default function Review({
  id,
  member,
  url,
  handle,
  submitted,
}: {
  id: string;
  member?: PublicTeamMember;
  url: string;
  handle: string;
  submitted: string;
}) {
  const [profile, setProfile] = useState(false);
  const [reason, setReason] = useState("");
  const [checked, setChecked] = useState<string[]>([]);
  const [busy, start] = useTransition();
  const toast = useToast();
  const links = homepageLinks(handle).filter((link) => !link.optional);
  const name = member
    ? getDisplayName(member.name, member.pizza_count)
    : "Member";
  function decide(decision: "approve" | "reject") {
    start(async () => {
      const result = await reviewWebring(
        decision === "approve" ? { id, decision } : { id, decision, reason },
      );
      if (!result.ok) toast.error(result.error.message);
      else
        toast.success(
          decision === "approve" ? "Site published." : "Request rejected.",
        );
    });
  }
  return (
    <article className={styles.panel}>
      <div className={styles.actions}>
        <UserAvatar name={name} image={member?.image} size={38} />
        <strong>{name}</strong>
        {member && (
          <Button size="small" onClick={() => setProfile(true)}>
            View profile
          </Button>
        )}
      </div>
      <p>
        <small>{submitted} IST</small>
      </p>
      <h2>
        <code>@{handle}</code>
      </h2>
      <a href={url} target="_blank" rel="noopener noreferrer">
        {url} ↗
      </a>
      <ul className={styles.links}>
        {links.map((link) => (
          <li key={link.label}>
            <label>
              <input
                type="checkbox"
                checked={checked.includes(link.href)}
                onChange={(event) =>
                  setChecked(
                    event.target.checked
                      ? [...checked, link.href]
                      : checked.filter((item) => item !== link.href),
                  )
                }
              />{" "}
              {link.label}
              <code>{link.href}</code>
            </label>
          </li>
        ))}
      </ul>
      <label>
        Reason for rejection
        <textarea
          value={reason}
          onChange={(event) => setReason(event.target.value)}
          maxLength={500}
        />
      </label>
      <div className={styles.actions}>
        <Button
          variant="primary"
          disabled={busy || checked.length !== links.length}
          onClick={() => decide("approve")}
        >
          Approve
        </Button>
        <Button
          variant="danger"
          disabled={busy || !reason.trim()}
          onClick={() => decide("reject")}
        >
          Reject
        </Button>
      </div>
      {profile && member && (
        <MemberSheet member={member} onClose={() => setProfile(false)} />
      )}
    </article>
  );
}
