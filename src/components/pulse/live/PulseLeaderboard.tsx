import type { PulseLiveRanking } from "@/lib/pulse/live/liveView";

import styles from "./PulseLive.module.scss";

type Props = {
  rankings: PulseLiveRanking[];
  /** The viewer's own name, to highlight their row. */
  highlight?: string | null;
  limit?: number;
  podium?: boolean;
};

/** Visible rankings: a podium for the top three, then a list. */
export default function PulseLeaderboard({
  rankings,
  highlight,
  limit = 10,
  podium = false,
}: Props) {
  if (rankings.length === 0) return null;
  const top = podium ? rankings.slice(0, 3) : [];
  const rest = rankings.slice(top.length, limit);
  return (
    <section className={styles.leaderboard} aria-label="Leaderboard">
      {top.length > 0 && (
        <ol className={styles.podium}>
          {top.map((entry) => (
            <li
              key={`${entry.rank}-${entry.displayName}`}
              className={`${styles.podiumStep} ${styles[`place${Math.min(entry.rank, 3)}`]}`}
            >
              <span className={styles.podiumRank}>#{entry.rank}</span>
              <span className={styles.podiumName}>{entry.displayName}</span>
              <span className={styles.podiumScore}>{entry.score} pts</span>
            </li>
          ))}
        </ol>
      )}
      {rest.length > 0 && (
        <ol className={styles.rankList} start={top.length + 1}>
          {rest.map((entry) => (
            <li
              key={`${entry.rank}-${entry.displayName}`}
              className={`${styles.rankRow} ${entry.displayName === highlight ? styles.mine : ""}`}
              aria-current={
                entry.displayName === highlight ? "true" : undefined
              }
            >
              <span className={styles.rankNumber}>#{entry.rank}</span>
              <span className={styles.rankName}>{entry.displayName}</span>
              <span className={styles.rankScore}>{entry.score} pts</span>
            </li>
          ))}
        </ol>
      )}
    </section>
  );
}
