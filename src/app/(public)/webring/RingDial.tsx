"use client";

import {
  useCallback,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type MouseEvent,
  type PointerEvent,
} from "react";
import dynamic from "next/dynamic";
import { useRouter } from "next/navigation";
import { ArrowUpRight, Shuffle } from "lucide-react";

import {
  reachableSites,
  siteName,
  stopNumber,
  type RingSite,
} from "@/lib/webring/ring";

import MemberSheet from "@/components/public/MemberSheet";
import Button from "@/components/shared/Button";

import Directory from "./Directory";
import Spectrum from "./Spectrum";
import styles from "./RingDial.module.scss";

const Modal = dynamic(() => import("@/components/shared/Modal"), {
  ssr: false,
});

// Zero is at 12 o'clock. Keep fractional stops until the pointer is released.
function positionAt(event: MouseEvent, bounds: DOMRect, count: number) {
  const angle = Math.atan2(
    event.clientX - bounds.left - bounds.width / 2,
    bounds.top + bounds.height / 2 - event.clientY,
  );
  return (count * angle) / (2 * Math.PI);
}

function nearestTurn(target: number, current: number, count: number) {
  return target + count * Math.round((current - target) / count);
}

function DialPointer({
  cursor,
  count,
  onDrop,
}: {
  cursor: number;
  count: number;
  onDrop: (position: number) => void;
}) {
  const [drag, setDrag] = useState<{
    id: number;
    bounds: DOMRect;
    x: number;
    y: number;
    position: number;
  } | null>(null);

  function dragPosition(event: PointerEvent<HTMLDivElement>) {
    if (
      !drag ||
      drag.id !== event.pointerId ||
      !event.currentTarget.hasPointerCapture(event.pointerId)
    )
      return;
    // A tap near the edge of the grip should not change a densely packed dial
    if (
      drag.position === cursor &&
      Math.hypot(event.clientX - drag.x, event.clientY - drag.y) < 3
    )
      return cursor;
    return nearestTurn(
      positionAt(event, drag.bounds, count),
      drag.position,
      count,
    );
  }

  function cancel(event: PointerEvent<HTMLDivElement>) {
    if (drag?.id === event.pointerId) setDrag(null);
  }

  return (
    <div
      aria-hidden="true"
      className={styles.pointer}
      data-draggable={count > 1}
      data-dragging={!!drag}
      style={
        {
          "--angle": (drag?.position ?? cursor) / count + "turn",
        } as CSSProperties
      }
      onPointerDown={(event) => {
        if (count < 2 || drag || !event.isPrimary || event.button !== 0) return;
        event.currentTarget.setPointerCapture(event.pointerId);
        setDrag({
          id: event.pointerId,
          bounds: event.currentTarget.parentElement!.getBoundingClientRect(),
          x: event.clientX,
          y: event.clientY,
          position: cursor,
        });
      }}
      onPointerMove={(event) => {
        const position = dragPosition(event);
        if (drag && position !== undefined) setDrag({ ...drag, position });
      }}
      onPointerUp={(event) => {
        const position = dragPosition(event);
        if (position === undefined) return;
        setDrag(null);
        onDrop(Math.round(position));
      }}
      onPointerCancel={cancel}
      onLostPointerCapture={cancel}
    />
  );
}

export default function RingDial({
  sites: directory,
  missing,
}: {
  sites: RingSite[];
  missing: boolean;
}) {
  const router = useRouter();
  const stage = useRef<HTMLElement>(null);
  const dial = useRef<HTMLDivElement>(null);
  const sites = useMemo(() => reachableSites(directory), [directory]);
  const count = sites.length;
  const dense = count > 24;
  const [cursor, setCursor] = useState(0);
  const [profile, setProfile] = useState(false);
  const index = count ? ((cursor % count) + count) % count : 0;
  const site = sites[index];
  const dismiss = () => router.replace("/webring", { scroll: false });
  // Keep full turns for directional moves, but take the shortest arc for a jump
  const select = useCallback(
    (target: number) => {
      setCursor((current) => nearestTurn(target, current, count));
    },
    [count],
  );
  const jump = useCallback(
    (target: number) => {
      select(target);
      stage.current?.focus({ preventScroll: true });
      dial.current?.scrollIntoView({ block: "center" });
    },
    [select],
  );
  function preview(direction: 1 | -1) {
    const neighbor = sites[(index + direction + count) % count];
    return (
      <button
        type="button"
        onClick={() => setCursor(cursor + direction)}
        className={styles.preview}
      >
        <span>{direction === -1 ? "← Previous" : "Next →"}</span>
        <strong>{siteName(neighbor)}</strong>
      </button>
    );
  }

  return (
    <div className={styles.container}>
      <section
        ref={stage}
        tabIndex={-1}
        className={styles.stage}
        aria-label="Browse sites"
        onKeyDown={(event) => {
          if (
            !count ||
            event.altKey ||
            event.ctrlKey ||
            event.metaKey ||
            profile
          )
            return;
          const onDial =
            event.target instanceof HTMLElement &&
            event.target.hasAttribute("aria-pressed");
          if (event.key === "ArrowLeft" || event.key === "ArrowRight") {
            event.preventDefault();
            const direction = event.key === "ArrowLeft" ? -1 : 1;
            setCursor(cursor + direction);
            if (onDial)
              stage.current
                ?.querySelectorAll<HTMLButtonElement>("[aria-pressed]")
                [(index + direction + count) % count].focus();
          }
        }}
      >
        <div ref={dial} className={styles.dial}>
          <Spectrum />
          {site && (
            <DialPointer cursor={cursor} count={count} onDrop={setCursor} />
          )}
          {dense ? (
            <div
              className={styles.ticks}
              style={{ "--pitch": 360 / count + "deg" } as CSSProperties}
              role="slider"
              tabIndex={0}
              aria-label="Site in ring"
              aria-valuenow={index + 1}
              aria-valuemin={1}
              aria-valuemax={count}
              aria-valuetext={siteName(site)}
              onKeyDown={(event) => {
                const targets: Record<string, number> = {
                  Home: 0,
                  End: count - 1,
                  ArrowUp: cursor + 1,
                  ArrowDown: cursor - 1,
                  ArrowLeft: cursor - 1,
                  ArrowRight: cursor + 1,
                };
                if (Object.hasOwn(targets, event.key)) {
                  event.stopPropagation();
                  event.preventDefault();
                  select(targets[event.key]);
                }
              }}
              onClick={(event) => {
                const rect = event.currentTarget.getBoundingClientRect();
                select(Math.round(positionAt(event, rect, count)));
              }}
            />
          ) : (
            sites.map((item, i) => (
              <button
                key={item.handle}
                type="button"
                className={styles.stop}
                aria-label={stopNumber(i) + " · " + siteName(item)}
                aria-pressed={index === i}
                title={siteName(item)}
                tabIndex={index === i ? 0 : -1}
                style={
                  { "--angle": (i / count) * 360 + "deg" } as CSSProperties
                }
                onClick={() => select(i)}
              >
                {stopNumber(i)}
              </button>
            ))
          )}
          <div className={styles.hub}>
            {!site && <h2>There are no sites to visit right now.</h2>}
            {site && (
              <div aria-live="polite" aria-atomic="true">
                <div className={styles.meta}>
                  {dense && (
                    <span className={styles.position}>
                      Site {stopNumber(index)} / {stopNumber(count - 1)}
                    </span>
                  )}
                  <span className={styles.handle} title={site.handle}>
                    @{site.handle}
                  </span>
                </div>
                <h2 title={siteName(site)}>{siteName(site)}</h2>
                <p className={styles.url} title={site.url}>
                  {site.url}
                </p>
                <div className={styles.actions}>
                  <a
                    className={styles.open}
                    href={site.url}
                    rel="noopener noreferrer"
                    target="_blank"
                  >
                    Open site <ArrowUpRight size={16} aria-hidden="true" />
                  </a>
                  {site.profile && (
                    <Button
                      onClick={() => setProfile(true)}
                      aria-haspopup="dialog"
                      className={styles.profile}
                    >
                      View profile
                    </Button>
                  )}
                </div>
              </div>
            )}
          </div>
        </div>
        {site && (
          <div className={styles.navigation}>
            <div className={styles.controls}>
              {preview(-1)}
              <button
                type="button"
                className={styles.random}
                title="Select a random site"
                aria-label="Select a random site"
                disabled={count < 2}
                onClick={() => {
                  const offset = 1 + Math.floor(Math.random() * (count - 1));
                  select((index + offset) % count);
                }}
              >
                <Shuffle size={17} />
              </button>
              {preview(1)}
            </div>
          </div>
        )}
      </section>
      {directory.length > 0 && (
        <Directory sites={directory} stops={sites} onSelect={jump} />
      )}
      {profile && site?.profile && (
        <MemberSheet
          member={site.profile}
          onClose={() => setProfile(false)}
          onNext={
            count > 1 && sites[(index + 1) % count].profile
              ? () => setCursor(cursor + 1)
              : undefined
          }
        />
      )}
      {missing && (
        <Modal
          title="Site not found in the ring"
          kicker="Webring"
          onClose={dismiss}
          maxWidth={480}
          footer={
            <Button variant="primary" onClick={dismiss}>
              Browse the ring
            </Button>
          }
        >
          This handle is unknown or the member has left the ring.
        </Modal>
      )}
    </div>
  );
}
