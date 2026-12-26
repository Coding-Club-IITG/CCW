import type { Metadata } from "next";
import { notFound } from "next/navigation";

import RealtimeTestClient from "./RealtimeTestClient";

export const metadata: Metadata = { title: "Pulse realtime test" };

/** Development-only page. Start its server with `pnpm tsx scripts/pulse-realtime-dev.ts`. */
export default function PulseRealtimeTestPage() {
  if (process.env.NODE_ENV === "production") notFound();
  return <RealtimeTestClient />;
}
