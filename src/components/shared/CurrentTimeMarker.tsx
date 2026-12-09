import type { CSSProperties } from "react";

import styles from "./CurrentTimeMarker.module.scss";

export default function CurrentTimeMarker({
  top,
}: {
  top: CSSProperties["top"];
}) {
  return <div aria-hidden="true" className={styles.marker} style={{ top }} />;
}
