"use client";

import { useState } from "react";
import { ChevronRight, Maximize2 } from "lucide-react";

import {
  buildTeamGroups,
  visibleTeamMembers,
  type PublicTeamMember,
} from "@/lib/users/team";
import { getDisplayName } from "@/lib/users/identity";

import CompatibleImage from "@/components/shared/CompatibleImage";
import MemberSheet from "@/components/public/MemberSheet";
import EmptyState from "@/components/shared/EmptyState";

import styles from "./Team.module.scss";

/** Roster grids + member sheet */
function Roster({ members }: { members: PublicTeamMember[] }) {
  const groups = buildTeamGroups(members);
  const flat = groups.flatMap((group) => group.entries);
  const [openIndex, setOpenIndex] = useState<number | null>(null);

  if (groups.length === 0) {
    return (
      <EmptyState
        title="No roster yet"
        hint="No public roster has been added for this tenure."
      />
    );
  }

  const active = openIndex === null ? null : flat[openIndex];

  return (
    <>
      {groups.map((group) => (
        <section
          key={group.id}
          id={group.id}
          className={styles.group}
          style={{ "--accent": group.accent } as React.CSSProperties}
        >
          <header className={styles.groupHeader}>
            <div className={styles.groupHeading}>
              <h3 className={styles.groupTitle}>{group.title}</h3>
              <span className={styles.groupCount}>
                {group.entries.length}{" "}
                {group.entries.length === 1 ? "member" : "members"}
              </span>
            </div>
            <p className={styles.groupBlurb}>{group.blurb}</p>
          </header>

          <div className={styles.grid}>
            {group.entries.map((entry) => {
              const index = flat.indexOf(entry);
              const displayName = getDisplayName(
                entry.member.name,
                entry.member.pizza_count,
              );
              return (
                <button
                  key={`${entry.member._id}-${entry.groupTitle}-${entry.position}`}
                  type="button"
                  className={styles.person}
                  onClick={() => setOpenIndex(index)}
                  aria-haspopup="dialog"
                  aria-label={`More about ${displayName}`}
                >
                  <span className={styles.photoFrame}>
                    <span className={styles.photo}>
                      <span className={styles.photoInitial} aria-hidden="true">
                        {entry.member.name.charAt(0)}
                      </span>
                      {entry.member.image && (
                        <CompatibleImage
                          src={entry.member.image}
                          alt=""
                          width={420}
                          height={420}
                          sizes="(max-width: 560px) 50vw, 210px"
                          className={styles.photoImage}
                        />
                      )}
                    </span>
                  </span>

                  <span className={styles.personName}>{displayName}</span>
                  {entry.position && (
                    <span className={styles.personRole}>{entry.position}</span>
                  )}

                  <span className={styles.personFoot}>
                    <span className={styles.personHint}>
                      {entry.member.bio ? "Read bio" : "View profile"}
                    </span>
                    <span className={styles.personExpand} aria-hidden="true">
                      <Maximize2 size={13} />
                    </span>
                  </span>
                </button>
              );
            })}
          </div>
        </section>
      ))}

      {active && (
        <MemberSheet
          {...active}
          onClose={() => setOpenIndex(null)}
          onNext={
            flat.length > 1
              ? () => setOpenIndex(((openIndex ?? 0) + 1) % flat.length)
              : undefined
          }
        />
      )}
    </>
  );
}

export default function TeamRosters({
  members,
  currentTenure,
}: {
  members: PublicTeamMember[];
  currentTenure: string;
}) {
  members = visibleTeamMembers(members);
  const [expanded, setExpanded] = useState<Set<string>>(new Set());

  const archives = [
    ...new Set(
      members
        .map((member) => member.tenure)
        .filter((tenure) => tenure !== currentTenure),
    ),
  ].sort((a, b) => b.localeCompare(a));

  return (
    <>
      <div className={styles.rosters}>
        <Roster
          members={members.filter((member) => member.tenure === currentTenure)}
        />
      </div>

      {archives.length > 0 && (
        <section className={styles.archives} aria-label="Previous tenures">
          <h2 className={styles.archivesTitle}>Previous tenures</h2>
          {archives.map((tenure) => {
            const open = expanded.has(tenure);
            const id = `team-${tenure}`;
            const count = members.filter(
              (member) => member.tenure === tenure,
            ).length;
            return (
              <div key={tenure} className={styles.archive}>
                <button
                  className={styles.archiveButton}
                  aria-expanded={open}
                  aria-controls={id}
                  onClick={() =>
                    setExpanded((old) => {
                      const next = new Set(old);
                      if (next.has(tenure)) next.delete(tenure);
                      else next.add(tenure);
                      return next;
                    })
                  }
                >
                  <ChevronRight
                    className={open ? styles.arrowOpen : styles.arrow}
                    aria-hidden="true"
                  />
                  <span className={styles.archiveTenure}>{tenure}</span>
                  <span className={styles.archiveCount}>
                    {count} {count === 1 ? "member" : "members"}
                  </span>
                </button>
                <div id={id} hidden={!open}>
                  {open && (
                    <Roster
                      members={members.filter(
                        (member) => member.tenure === tenure,
                      )}
                    />
                  )}
                </div>
              </div>
            );
          })}
        </section>
      )}
    </>
  );
}
