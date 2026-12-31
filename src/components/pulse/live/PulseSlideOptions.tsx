import { optionLabel, type PulseLiveQuestion } from "@/lib/pulse/live/liveView";

import styles from "./PulseLive.module.scss";

type Props = {
  question: PulseLiveQuestion;
  /** Live counts, for host eyes only. */
  counts?: Record<string, number> | null;
  size?: "compact" | "large";
};

/** The options of a question, read-only. Marks correct ones only when the payload carries them. */
export default function PulseSlideOptions({
  question,
  counts,
  size = "compact",
}: Props) {
  const correct = question.correctOptions ?? [];
  return (
    <ol
      className={`${styles.optionGrid} ${size === "large" ? styles.large : ""}`}
      aria-label="Options"
    >
      {question.options.map((option, index) => {
        const isCorrect = correct.includes(index);
        return (
          <li
            key={index}
            className={`${styles.optionCard} ${isCorrect ? styles.correct : ""}`}
          >
            <span className={styles.letter} aria-hidden="true">
              {optionLabel(index)}
            </span>
            <span className={styles.optionText}>{option}</span>
            {isCorrect && (
              <span className={styles.correctTag}>
                {question.answerRevealed ? "Correct" : "Answer"}
              </span>
            )}
            {counts && (
              <span className={styles.optionCount}>
                {counts[String(index)] ?? 0}
              </span>
            )}
          </li>
        );
      })}
    </ol>
  );
}
