import { optionLabel, type PulseLiveQuestion } from "@/lib/pulse/live/liveView";

import styles from "./PulseLive.module.scss";

type Props = {
  question: PulseLiveQuestion;
  counts: Record<string, number>;
  /** Show which options are correct, when the viewer may know. */
  showCorrect?: boolean;
};

/** Response counts per option, as bars with the numbers written out. */
export default function PulseResultsChart({
  question,
  counts,
  showCorrect,
}: Props) {
  const values = question.options.map((_, index) => counts[String(index)] ?? 0);
  const total = values.reduce((sum, value) => sum + value, 0);
  const max = Math.max(1, ...values);
  const correct = showCorrect ? (question.correctOptions ?? []) : [];
  return (
    <figure className={styles.chart}>
      <figcaption className={styles.chartCaption}>
        {total} {total === 1 ? "response" : "responses"}
      </figcaption>
      <ol className={styles.chartList}>
        {question.options.map((option, index) => {
          const value = values[index];
          const percent = total ? Math.round((value / total) * 100) : 0;
          const isCorrect = correct.includes(index);
          return (
            <li
              key={index}
              className={`${styles.chartRow} ${isCorrect ? styles.correct : ""}`}
            >
              <span className={styles.chartLabel}>
                <span className={styles.letter} aria-hidden="true">
                  {optionLabel(index)}
                </span>
                <span className={styles.chartText}>{option}</span>
                {isCorrect && (
                  <span className={styles.correctTag}>Correct</span>
                )}
              </span>
              <span className={styles.chartTrack} aria-hidden="true">
                <span
                  className={styles.chartBar}
                  style={{ width: `${(value / max) * 100}%` }}
                />
              </span>
              <span className={styles.chartValue}>
                {value} ({percent}%)
              </span>
            </li>
          );
        })}
      </ol>
    </figure>
  );
}
