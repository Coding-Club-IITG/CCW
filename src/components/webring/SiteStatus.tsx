import { WEBRING_STATUS, type WebringStatus } from "@/lib/constants";
import { formatDateTime } from "@/lib/shared/dates";

import styles from "./SiteStatus.module.scss";

export default function SiteStatus({
  status,
  checkedAt,
}: {
  status: WebringStatus;
  checkedAt?: string;
}) {
  const [symbol, label] = WEBRING_STATUS[status];
  return (
    <span className={styles.status}>
      <b aria-hidden="true" className={styles[status]}>
        {symbol}
      </b>{" "}
      {label}
      {checkedAt && (
        <time dateTime={checkedAt}>
          Last checked {formatDateTime(checkedAt)} IST
        </time>
      )}
    </span>
  );
}
