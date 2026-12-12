"use client";

import { useEffect, useRef } from "react";

import styles from "./RingDial.module.scss";

const tokens = [
  "--brand-red",
  "--brand-ember",
  "--brand-lime",
  "--brand-sky",
  "--brand-violet",
  "--brand-red",
];
const turn = 2 * Math.PI;

// Draw each band once. Only its transform changes during animation.
function drawBand(canvas: HTMLCanvasElement, band: number) {
  const context = canvas.getContext("2d");
  if (!context) return;
  const size = Math.min(
    1500,
    Math.ceil(canvas.clientWidth * Math.min(window.devicePixelRatio, 2)),
  );
  canvas.width = canvas.height = size;
  context.translate(size / 2, size / 2);
  context.scale(size / 500, size / 500);
  const palette = getComputedStyle(canvas);
  const gradient = context.createConicGradient(-Math.PI / 2, 0, 0);
  tokens.forEach((token, i) =>
    gradient.addColorStop(
      i / (tokens.length - 1),
      palette.getPropertyValue(token).trim(),
    ),
  );
  context.strokeStyle = gradient;
  for (let line = 0; line < 12; line++) {
    context.beginPath();
    context.globalAlpha = 0.28 + 0.65 * (1 - line / 12);
    context.lineWidth = line === 0 ? 1.8 : 1;
    for (let i = 0; i <= 540; i++) {
      const a = (turn * i) / 540;
      const radius =
        205 +
        (line - 5.5) * 2 +
        10 * Math.sin((band + 3) * a + line * 0.29) +
        5 * Math.cos(7 * a - line * 0.18);
      context.lineTo(radius * Math.cos(a), radius * Math.sin(a));
    }
    context.closePath();
    context.stroke();
  }
}

export default function Spectrum() {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const rim = ref.current!;
    const resize = new ResizeObserver(() =>
      rim.querySelectorAll("canvas").forEach(drawBand),
    );
    resize.observe(rim);
    const visibility = new IntersectionObserver(([entry]) => {
      rim.dataset.visible = String(entry.isIntersecting);
    });
    visibility.observe(rim);
    return () => {
      resize.disconnect();
      visibility.disconnect();
    };
  }, []);
  return (
    <div ref={ref} aria-hidden="true" className={styles.rim}>
      <canvas />
      <canvas />
    </div>
  );
}
