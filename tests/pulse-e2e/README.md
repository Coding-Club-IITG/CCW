# Pulse Phase 4 End-to-End & Transport Load Suite

Repeatable verification suite for Pulse realtime synchronization, role-based payload projection, idempotency, failure recovery, and transport concurrency.

## Components

- **Test-only Next.js harness page:** [page.tsx](../../src/app/(public)/pulse/test-harness/page.tsx) + [PulseTestHarnessClient.tsx](../../src/app/(public)/pulse/test-harness/PulseTestHarnessClient.tsx)
  - Guarded in production (`notFound()` unless `NODE_ENV !== "production"` or `PULSE_ENABLE_TEST_HARNESS === "true"`).
- **Scripted Socket.IO server & fixtures:** [scriptedServer.ts](./scriptedServer.ts)
  - Uses `attachPulseSocketServer`, `createTestCounterService`, `InMemoryPulseIdempotencyStore` (or `RedisPulseIdempotencyStore` when `REDIS_URL` is provided), and `PULSE_TEST_ACTORS` (`H`, `P1`, `P2`, `B1`).
  - Exposes fault-injection endpoints (`/__test/faults`, `/__test/revoke`, `/__test/emit-filtered`, `/__test/reset`, `/__test/state`).
- **Playwright multi-context browser suite:** [browserSuite.ts](./browserSuite.ts)
  - Opens 4 isolated `BrowserContext`s (`H`, `P1`, `P2` in Quiz `A`; `B1` in Quiz `B`).
  - Inspects both visible DOM state and captured Socket.IO packets.
  - Verifies offline/reconnect convergence, dropped ack + idempotent retry (`requestId` vs `idempotencyKey`), delayed snapshot, duplicate event deduplication, skipped-update gap recovery, filtered host-only catch-up (`prevVisibleVersion`), access revocation, and negative proofs (intentional cross-room leak & stale state detection).
- **Configurable load driver:** [loadDriver.ts](./loadDriver.ts)
  - Parameterized `--rooms`, `--clients-per-room`, `--ramp-seconds`, `--reconnect-rate`, `--mutations`, `--target-url`, `--socket-path`.
- **Report generator:** [reporter.ts](./reporter.ts) & [runAll.ts](./runAll.ts)

## Exact Run Commands

### 1. Browser suite (scripted server)
```bash
pnpm test:pulse:e2e
# or directly:
npx tsx tests/pulse-e2e/browserSuite.ts
```

### 2. Transport load smoke test (3 rooms × 10 clients, 2s ramp)
```bash
pnpm test:pulse:load:smoke
# or directly:
npx tsx tests/pulse-e2e/loadDriver.ts --smoke
```

### 3. Transport load scale scenario (3 rooms × 500 clients, 30s ramp)
```bash
pnpm test:pulse:load:500x3
# or directly:
npx tsx tests/pulse-e2e/loadDriver.ts --rooms 3 --clients-per-room 500 --ramp-seconds 30 --reconnect-rate 0.1 --mutations 5
```

### 4. Combined suite + Markdown/JSON report
```bash
pnpm test:pulse:report
# include 3x500 scale test:
npx tsx tests/pulse-e2e/runAll.ts --with-scale
```

### 5. Running against an integrated Pulse server
Set `PULSE_TARGET_URL`, `PULSE_HARNESS_URL` (optional), `PULSE_SOCKET_PATH`, and `PULSE_TEST_ENV=integrated`:
```bash
PULSE_TEST_ENV=integrated PULSE_TARGET_URL=http://127.0.0.1:3077 PULSE_HARNESS_URL=http://127.0.0.1:3077/pulse/test-harness npx tsx tests/pulse-e2e/browserSuite.ts
PULSE_TEST_ENV=integrated PULSE_TARGET_URL=http://127.0.0.1:3077 npx tsx tests/pulse-e2e/loadDriver.ts --rooms 3 --clients-per-room 500 --ramp-seconds 30
```

## Pulse 5.5 live views (fixture-only)

[liveViewsSuite.ts](./liveViewsSuite.ts) drives the dev preview page `/pulse/live-preview`, where the Host Control Centre, Presenter View and two Participant Live Views share one in-memory mock session (`src/lib/pulse/live/mockSession.ts`). It runs the issue's example (timed MCQ, one submitted and one unsent answer, pause, reconnect, resume, close, reveal), a lost acknowledgement, a slide change, a presenter hand-off and keyboard answering, checks the projector and participant payloads for private fields before reveal, and saves phone and projector screenshots.

```bash
pnpm test:pulse:live-views
# or against a running dev server:
PULSE_PREVIEW_URL=http://127.0.0.1:3000 pnpm test:pulse:live-views
```

Results go to `reports/live-views-fixture.{json,md}` and screenshots to `reports/live-views/`, separate from the 4.5 results above. These are fixture results only: the integrated run of a complete host-paced MCQ needs 5.1, 5.3 and 5.4 merged.
