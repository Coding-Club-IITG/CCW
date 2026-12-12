"use client";

import { getDisplayName } from "@/lib/users/identity";
import {
  githubProfileUrl,
  normalizeLinkedInUrl,
} from "@/lib/users/socialLinks";
import { teamRoles, type PublicTeamMember } from "@/lib/users/team";

import CompatibleImage from "@/components/shared/CompatibleImage";
import Sheet from "@/components/shared/Sheet";
import { IconGithub, IconLinkedIn } from "@/components/shared/Icons";

import styles from "./MemberSheet.module.scss";

export default function MemberSheet({
  member,
  accent = "var(--primary)",
  groupTitle,
  position,
  onClose,
  onNext,
}: {
  member: PublicTeamMember;
  accent?: string;
  groupTitle?: string;
  position?: string;
  onClose: () => void;
  onNext?: () => void;
}) {
  const github = githubProfileUrl(member.githubId);
  const linkedin = normalizeLinkedInUrl(member.linkedinUrl);
  const role = teamRoles(member)[0] ?? member.roles?.[0];
  groupTitle ??= role?.module ?? "Coding Club";
  position ??= role?.position;
  return (
    <Sheet
      label={getDisplayName(member.name, member.pizza_count)}
      accent={accent}
      onClose={onClose}
      footer={
        onNext ? (
          <button type="button" className={styles.sheetNext} onClick={onNext}>
            Next member →
          </button>
        ) : undefined
      }
    >
      <div
        className={styles.sheet}
        style={{ "--accent": accent } as React.CSSProperties}
      >
        <div className={styles.sheetPortrait}>
          <span className={styles.sheetInitial} aria-hidden="true">
            {member.name.charAt(0)}
          </span>
          {member.image && (
            <CompatibleImage
              src={member.image}
              alt=""
              width={720}
              height={720}
              sizes="(max-width: 760px) 100vw, 320px"
              className={styles.sheetPhoto}
            />
          )}
        </div>

        <div className={styles.sheetBody}>
          <h2 className={styles.sheetName}>
            {getDisplayName(member.name, member.pizza_count)}
          </h2>

          {member.bio ? (
            <blockquote className={styles.sheetBio}>{member.bio}</blockquote>
          ) : (
            <p className={styles.sheetNoBio}>
              This member hasn&rsquo;t written a bio yet.
            </p>
          )}

          <dl className={styles.sheetFacts}>
            <div className={styles.sheetFact}>
              <dt>module</dt>
              <dd>{groupTitle}</dd>
            </div>
            <div className={styles.sheetFact}>
              <dt>position</dt>
              <dd>{position ?? "Member"}</dd>
            </div>
            <div className={styles.sheetFact}>
              <dt>tenure</dt>
              <dd>{member.tenure}</dd>
            </div>
          </dl>

          {(github || linkedin) && (
            <div className={styles.sheetSocials}>
              {github && (
                <a
                  href={github}
                  target="_blank"
                  rel="noopener noreferrer"
                  className={styles.sheetSocial}
                >
                  <IconGithub width={15} height={15} aria-hidden="true" />
                  GitHub
                </a>
              )}
              {linkedin && (
                <a
                  href={linkedin}
                  target="_blank"
                  rel="noopener noreferrer"
                  className={styles.sheetSocial}
                >
                  <IconLinkedIn width={15} height={15} aria-hidden="true" />
                  LinkedIn
                </a>
              )}
            </div>
          )}
        </div>
      </div>
    </Sheet>
  );
}
