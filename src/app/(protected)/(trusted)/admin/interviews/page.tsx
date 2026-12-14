import Link from "next/link";
import { ArrowUpRight } from "lucide-react";
import { currentOrganizer, pageRead } from "@/lib/interviews/http";
import { listLinks } from "@/lib/interviews/store";
import BackLink from "@/components/shared/BackLink";
import EmptyState from "@/components/shared/EmptyState";
import CreateLink from "@/components/interviews/CreateLink";
import styles from "@/components/interviews/Interviews.module.scss";

export default async function Interviews() {
  const organizer = await pageRead(currentOrganizer);
  const links = await listLinks(organizer);
  return (
    <>
      {organizer.isSeniorCoordinator ? (
        <BackLink href="/internal/dashboard" label="Member Dashboard" />
      ) : (
        <BackLink href="/admin" label="Administration" />
      )}
      <header className={styles.heading}>
        <h1>Interview Scheduler</h1>
        <CreateLink scopes={organizer.scopes} />
      </header>
      <section>
        <div className={styles.sectionHead}>
          <h2>Interview links</h2>
          <span>{links.length}</span>
        </div>
        {links.length ? (
          <ul className={styles.list}>
            {links.map((link) => (
              <li key={link.id}>
                <Link href={"/admin/interviews/" + link.id}>
                  <div>
                    <span className={styles.meta}>
                      {link.scope}
                      {link.coordinatorVisible &&
                        " · Shared with Senior Coordinators"}
                    </span>
                    <strong>{link.title}</strong>
                  </div>
                  <span className={styles.state} data-state={link.state}>
                    {link.state}
                  </span>
                  <ArrowUpRight size={17} aria-hidden="true" />
                </Link>
              </li>
            ))}
          </ul>
        ) : (
          <EmptyState
            title="No interview links yet"
            hint="Create a link to start scheduling interviews."
          />
        )}
      </section>
    </>
  );
}
