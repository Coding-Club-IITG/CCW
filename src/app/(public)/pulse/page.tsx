import type { Metadata } from "next";
import { Suspense } from "react";
import PulseLandingClient from "./PulseLandingClient";
import styles from "./PulseLanding.module.scss";

export const metadata: Metadata = {
  title: "Pulse | Coding Club IITG",
  description:
    "Interactive real-time quizzes and presentations for Coding Club IITG.",
};

export default function PulseLandingPage() {
  return (
    <div className={styles["pulse-page"]}>
      <Suspense fallback={<PulseLandingSkeleton />}>
        <PulseLandingClient />
      </Suspense>
    </div>
  );
}

function PulseLandingSkeleton() {
  return (
    <main className={styles["pulse-skeleton"]} aria-label="Loading Pulse">
      <div className={styles["pulse-skeleton-header"]}>
        <div
          className={`${styles["pulse-skeleton-line"]} ${styles["pulse-skeleton-kicker"]}`}
        />
        <div
          className={`${styles["pulse-skeleton-line"]} ${styles["pulse-skeleton-title"]}`}
        />
        <div
          className={`${styles["pulse-skeleton-line"]} ${styles["pulse-skeleton-lead"]}`}
        />
      </div>
      <div className={styles["pulse-skeleton-section"]}>
        <div
          className={`${styles["pulse-skeleton-line"]} ${styles["pulse-skeleton-input"]}`}
        />
        <div
          className={`${styles["pulse-skeleton-line"]} ${styles["pulse-skeleton-button"]}`}
        />
      </div>
    </main>
  );
}
