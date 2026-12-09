import { ArrowUpRight } from "lucide-react";
import type { Metadata } from "next";
import Link from "next/link";

import { campusIdentity } from "@/lib/campus/auth";
import { CAMPUS_INTERVIEWS_PATH } from "@/lib/constants";
import { listMyInterviews } from "@/lib/interviews/store";
import type { BookedInterview } from "@/lib/interviews/types";
import { formatDate, formatTime } from "@/lib/shared/dates";
import InterviewSignIn from "@/components/interviews/InterviewSignIn";
import EmptyState from "@/components/shared/EmptyState";

import styles from "@/components/interviews/CampusInterviews.module.scss";

export const metadata: Metadata = { title: "My interviews" };
const invitationHint =
  "To book a time, open the invitation link from your organizer.";

function Bookings({
  title,
  bookings,
}: {
  title: string;
  bookings: BookedInterview[];
}) {
  if (!bookings.length) return null;
  return (
    <section className={styles.group}>
      <h2>{title}</h2>
      <ul className={styles.rows}>
        {bookings.map(({ token, title, scope, start, end }) => (
          <li key={token} className={styles.row}>
            <Link prefetch={false} href={CAMPUS_INTERVIEWS_PATH + "/" + token}>
              <div>
                <p>{scope}</p>
                <h3>{title}</h3>
              </div>
              <time className={styles.when} dateTime={start}>
                {formatDate(start)}
                <span>
                  {formatTime(start)} - {formatTime(end)}
                </span>
              </time>
              <span className={styles.open}>
                View interview <ArrowUpRight size={15} aria-hidden="true" />
              </span>
            </Link>
          </li>
        ))}
      </ul>
    </section>
  );
}

export default async function MyInterviews({
  searchParams,
}: {
  searchParams: Promise<{ signInError?: string }>;
}) {
  const who = await campusIdentity();
  const bookings = who ? await listMyInterviews(who) : [];
  const now = new Date().toISOString();
  return (
    <>
      <header className={styles.header}>
        <h1>My interviews</h1>
        <p>{bookings.length ? "All times in IST" : invitationHint}</p>
      </header>
      {!who ? (
        <InterviewSignIn
          returnTo={CAMPUS_INTERVIEWS_PATH}
          error={(await searchParams).signInError}
        />
      ) : bookings.length ? (
        <>
          <Bookings
            title="Upcoming interviews"
            bookings={bookings.filter((b) => b.end > now)}
          />
          <Bookings
            title="Past interviews"
            bookings={bookings.filter((b) => b.end <= now).reverse()}
          />
        </>
      ) : (
        <EmptyState title="You haven’t booked an interview yet." />
      )}
    </>
  );
}
