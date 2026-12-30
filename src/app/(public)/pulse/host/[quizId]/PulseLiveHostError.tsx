import Link from "next/link";

import PulseSignInPrompt from "@/components/pulse/PulseSignInPrompt";
import BackLink from "@/components/shared/BackLink";
import InlineNotice from "@/components/shared/InlineNotice";
import { pulseErrorMessage, type PulseAppError } from "@/lib/pulse/constants";

import styles from "./PulseHostQuiz.module.scss";

/** Sign-in prompt or error for the live host pages. */
export default function PulseLiveHostError({
  error,
  callbackURL,
}: {
  error: PulseAppError;
  callbackURL: string;
}) {
  return (
    <div className={styles.page}>
      <div className={styles.backWrap}>
        <BackLink href="/pulse/host" label="Back to Host Dashboard" />
      </div>
      {error.code === "PULSE_NOT_AUTHORIZED" ? (
        <PulseSignInPrompt callbackURL={callbackURL} />
      ) : (
        <div className={styles.errorState}>
          <InlineNotice tone="info">{pulseErrorMessage(error)}</InlineNotice>
          <Link href="/pulse/host" className={styles.backLink}>
            Return to Quizzes
          </Link>
        </div>
      )}
    </div>
  );
}
