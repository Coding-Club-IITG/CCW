import { CalendarDays } from "lucide-react";

import { CAMPUS_AUTH_PATH } from "@/lib/constants";
import InlineNotice from "@/components/shared/InlineNotice";

import styles from "./CampusInterviews.module.scss";

export default function InterviewSignIn({
  returnTo,
  error,
  invitation = false,
}: {
  returnTo: string;
  error?: string;
  invitation?: boolean;
}) {
  return (
    <section className={styles.signIn}>
      <CalendarDays className={styles.icon} size={24} aria-hidden="true" />
      <div>
        <h2>
          {invitation ? "Choose an interview time" : "Find your bookings"}
        </h2>
        <p>
          Use your institute account to see
          {invitation
            ? " the schedule and book a time."
            : " your interview times and meeting details."}
        </p>
        {error && (
          <InlineNotice tone="error">
            Sign-in failed. Try again with your IIT Guwahati Microsoft account.
          </InlineNotice>
        )}
        <a
          className={styles.signInAction}
          href={
            CAMPUS_AUTH_PATH + "/sign-in?" + new URLSearchParams({ returnTo })
          }
        >
          Sign in with IITG SSO
        </a>
      </div>
    </section>
  );
}
