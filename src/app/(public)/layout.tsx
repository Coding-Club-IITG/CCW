import { publicAnalyticsEnabled } from "@/lib/telemetry/publicPageViews";
import SiteShell from "@/components/layout/SiteShell";
import PublicPageTracker from "@/components/public/PublicPageTracker";

export default function PublicLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  return (
    <SiteShell>
      {publicAnalyticsEnabled() && <PublicPageTracker />}
      {children}
    </SiteShell>
  );
}
