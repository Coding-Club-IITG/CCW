import type { Metadata } from "next";
import { campusIdentity } from "@/lib/campus/auth";
import { CAMPUS_INTERVIEWS_PATH } from "@/lib/constants";
import { pageRead } from "@/lib/interviews/http";
import { participantView, publishedLink } from "@/lib/interviews/store";
import CandidateCalendar from "@/components/interviews/CandidateCalendar";
import InterviewSignIn from "@/components/interviews/InterviewSignIn";
import BackLink from "@/components/shared/BackLink";
import styles from "@/components/interviews/Interviews.module.scss";

export const metadata: Metadata = { title: "Interview booking" };

export default async function InterviewInvitation({
  params,
  searchParams,
}: {
  params: Promise<{ token: string }>;
  searchParams: Promise<{ signInError?: string }>;
}) {
  const { token } = await params;
  const link = await pageRead(() => publishedLink(token));
  const who = await campusIdentity();
  return (
    <>
      <BackLink href={CAMPUS_INTERVIEWS_PATH} label="My interviews" />
      {who ? (
        <CandidateCalendar
          initial={participantView(link, who)}
          token={token}
          asOf={Date.now()}
          name={who.name}
          email={who.email}
        />
      ) : (
        <>
          <header className={styles.heading}>
            <div>
              <p className={styles.meta}>{link.title}</p>
              <h1>{link.scope} Interviews</h1>
            </div>
          </header>
          <InterviewSignIn
            returnTo={CAMPUS_INTERVIEWS_PATH + "/" + token}
            invitation
            error={(await searchParams).signInError}
          />
        </>
      )}
    </>
  );
}
