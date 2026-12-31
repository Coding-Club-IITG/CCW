import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { Suspense } from "react";

import PulseLivePreviewClient from "./PulseLivePreviewClient";

export const dynamic = "force-dynamic";

export const metadata: Metadata = {
  title: "Live View Preview | Pulse | Coding Club IITG",
  robots: { index: false, follow: false },
};

/** Fixture switcher for the live views. Not available in production. */
export default function PulseLivePreviewPage() {
  const enabled =
    process.env.NODE_ENV !== "production" ||
    process.env.PULSE_ENABLE_TEST_HARNESS === "true";
  if (!enabled) notFound();
  return (
    <Suspense>
      <PulseLivePreviewClient />
    </Suspense>
  );
}
