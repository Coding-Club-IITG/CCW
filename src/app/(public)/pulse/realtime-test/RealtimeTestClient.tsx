"use client";

import { useState } from "react";

import PulseConnectionStatus from "@/components/pulse/PulseConnectionStatus";
import { usePulseQuiz } from "@/components/pulse/usePulseQuiz";
import Button from "@/components/shared/Button";
import styles from "./RealtimeTest.module.scss";

const SERVER_URL = "http://127.0.0.1:3055";

function QuizPanel({ quizId, user }: { quizId: string; user: string }) {
  const { state, can, sendCommand, retry } = usePulseQuiz(quizId, {
    url: SERVER_URL,
    getAuth: () => ({ user }),
  });
  return (
    <>
      <PulseConnectionStatus state={state} onRetry={retry} />
      <div className={styles.controls}>
        <Button
          disabled={!can("counter.increment")}
          onClick={() => void sendCommand("counter.increment", { delta: 1 })}
        >
          Add 1
        </Button>
        <Button disabled={!can("quiz.pause")}>Host-only control</Button>
      </div>
      <pre className={styles.state}>{JSON.stringify(state, null, 2)}</pre>
    </>
  );
}

export default function RealtimeTestClient() {
  const [quizId, setQuizId] = useState("A");
  const [user, setUser] = useState("P2");
  return (
    <main className={styles.page}>
      <h1>Pulse realtime test</h1>
      <div className={styles.controls}>
        <label>
          Quiz{" "}
          <select value={quizId} onChange={(e) => setQuizId(e.target.value)}>
            <option>A</option>
            <option>B</option>
          </select>
        </label>
        <label>
          User{" "}
          <select value={user} onChange={(e) => setUser(e.target.value)}>
            <option value="H">H (host)</option>
            <option value="P1">P1 (signed in)</option>
            <option value="P2">P2 (guest)</option>
          </select>
        </label>
      </div>
      <QuizPanel key={user} quizId={quizId} user={user} />
    </main>
  );
}
