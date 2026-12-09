"use client";

import { useEffect, useId, useRef, useState } from "react";
import { Info } from "lucide-react";
import { useEscapeLayer } from "@/components/shared/overlayStack";
import styles from "./Interviews.module.scss";

export default function BookingHelp({
  initiallyOpen,
}: {
  initiallyOpen: boolean;
}) {
  const [open, setOpen] = useState(initiallyOpen);
  const root = useRef<HTMLDivElement>(null);
  const id = useId();
  useEscapeLayer(open, () => setOpen(false));
  useEffect(() => {
    if (!open) return;
    const dismissOutside = (event: Event) => {
      if (!root.current?.contains(event.target as Node)) setOpen(false);
    };
    document.addEventListener("pointerdown", dismissOutside);
    document.addEventListener("focusin", dismissOutside);
    return () => {
      document.removeEventListener("pointerdown", dismissOutside);
      document.removeEventListener("focusin", dismissOutside);
    };
  }, [open]);

  return (
    <div ref={root} className={styles.help}>
      <button
        type="button"
        className={styles.helpButton}
        aria-label="Booking help"
        aria-expanded={open}
        aria-controls={id}
        onClick={() => setOpen(!open)}
      >
        <Info size={20} aria-hidden="true" />
      </button>
      <div id={id} className={styles.helpPopover} hidden={!open}>
        <strong>Choose one interview time</strong>
        <p>
          Select an open slot and confirm your details to book it. You can
          switch to another open slot before booking closes.
        </p>
      </div>
    </div>
  );
}
