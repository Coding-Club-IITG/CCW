"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { formatRemainingTime } from "@/lib/shared/dates";
import { AppResultError, expectAppData } from "@/lib/api/result";

export async function send<T>(url: string, body: unknown) {
  return expectAppData<T>(
    await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    }),
  );
}
export function message(error: unknown) {
  if (error instanceof AppResultError)
    return Object.values(error.detail.fields ?? {}).flat()[0] ?? error.message;
  return "Could not reach the calendar. Try again.";
}
export function useCalendar<T>(initial: T, url: string, interval: number) {
  const [view, setView] = useState(initial);
  const [notice, setNotice] = useState("");
  const sequence = useRef(0);
  const invalidate = useCallback(() => {
    sequence.current++;
  }, []);
  const accept = (value: T) => {
    sequence.current++;
    setView(value);
  };
  const refresh = useCallback(async () => {
    const request = ++sequence.current;
    try {
      const response = await fetch(url, { cache: "no-store" });
      if (sequence.current !== request) return;
      if (response.status === 404 || response.status === 401) {
        window.location.reload();
        return;
      }
      const next = await expectAppData<T>(response);
      if (sequence.current === request) setView(next);
    } catch (error) {
      if (sequence.current === request) setNotice(message(error));
    }
  }, [url]);
  useEffect(() => {
    const visible = () => {
      if (document.visibilityState === "visible") void refresh();
    };
    visible();
    const timer = window.setInterval(visible, interval);
    document.addEventListener("visibilitychange", visible);
    window.addEventListener("focus", visible);
    return () => {
      invalidate();
      clearInterval(timer);
      document.removeEventListener("visibilitychange", visible);
      window.removeEventListener("focus", visible);
    };
  }, [refresh, interval, invalidate]);
  return { view, accept, refresh, notice, setNotice };
}

export function useNow(initial: number | null = null) {
  const [now, setNow] = useState<number | null>(initial);
  useEffect(() => {
    const tick = () => setNow(Date.now());
    tick();
    const timer = window.setInterval(tick, 1000);
    return () => clearInterval(timer);
  }, []);
  return now;
}
export function remaining(target: string, now: number | null) {
  if (now === null) return "…";
  const seconds = Math.max(0, Math.ceil((Date.parse(target) - now) / 1000));
  const days = Math.floor(seconds / 86400);
  return (days ? days + "d " : "") + formatRemainingTime(seconds % 86400, true);
}
