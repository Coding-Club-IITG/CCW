import { notFound } from "next/navigation";
import PulseTestHarnessClient from "./PulseTestHarnessClient";

export const dynamic = "force-dynamic";

export default function PulseTestHarnessPage() {
  const enabled =
    process.env.NODE_ENV !== "production" ||
    process.env.PULSE_ENABLE_TEST_HARNESS === "true";

  if (!enabled) {
    notFound();
  }

  return <PulseTestHarnessClient />;
}
