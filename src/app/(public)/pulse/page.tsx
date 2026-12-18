import type { Metadata } from "next";
import { Suspense } from "react";
import Link from "next/link";

import PulseLandingClient from "./PulseLandingClient";

export const metadata: Metadata = {
  title: "Pulse | Coding Club IITG",
  description:
    "Interactive real-time quizzes and presentations for Coding Club IITG.",
};

export default function PulseLandingPage({
  searchParams,
}: {
  searchParams: Promise<{ code?: string }>;
}) {
  return (
    <div className="pulse-page">
      <Suspense fallback={<PulseLandingSkeleton />}>
        <PulseLandingClient searchParams={searchParams} />
      </Suspense>
    </div>
  );
}

function PulseLandingSkeleton() {
  return (
    <main className="pulse-skeleton">
      <div className="pulse-skeleton-header">
        <div className="pulse-skeleton-line pulse-skeleton-kicker" />
        <div className="pulse-skeleton-line pulse-skeleton-title" />
        <div className="pulse-skeleton-line pulse-skeleton-lead" />
      </div>
      <div className="pulse-skeleton-section">
        <div className="pulse-skeleton-line pulse-skeleton-input" />
        <div className="pulse-skeleton-line pulse-skeleton-button" />
      </div>
    </main>
  );
}
