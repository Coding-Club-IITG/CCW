import type { Metadata } from "next";
import SiteShell from "@/components/layout/SiteShell";
import styles from "./CampusLayout.module.scss";

export const metadata: Metadata = {
  title: "Campus",
  robots: { index: false, follow: false },
  referrer: "no-referrer",
};
export const dynamic = "force-dynamic";
export default function Layout({ children }: { children: React.ReactNode }) {
  return (
    <SiteShell memberLoginLabel="Member login">
      <div className={styles.page}>{children}</div>
    </SiteShell>
  );
}
