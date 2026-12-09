import type { ReactNode } from "react";
import Footer from "./Footer/Footer";
import Navbar from "./Navbar/Navbar";
import styles from "./SiteShell.module.scss";

export default function SiteShell({
  children,
  memberLoginLabel,
}: {
  children: ReactNode;
  memberLoginLabel?: string;
}) {
  return (
    <div className={styles.shell}>
      <Navbar memberLoginLabel={memberLoginLabel} />
      <main className={styles.main}>{children}</main>
      <Footer />
    </div>
  );
}
