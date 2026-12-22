# Pulse Phase 4 Verification & Transport Load Report

- **Generated at:** `2026-12-22T13:51:44.582Z`
- **Notice:** Simulated/scripted server results are explicitly labeled `scripted` and do not establish integrated production deployment behavior until executed against the integrated Phase 4.1–4.4 server.

## Browser Multi-Context Suite (`scripted`)

- **Target URL:** `http://127.0.0.1:56386`
- **Overall Passed:** PASS
- **Server Mutation Count:** 1
- **Redis Latency:** unavailable (in-memory store)

| Scenario | Result | Expected | Observed | Duration |
|---|---|---|---|---|
| `multi-viewer-projection-and-isolation` | PASS | H, P1, P2 agree on Quiz A shared state; private fields stay scoped; B1 sees only Quiz B | H=owner(v10), P1=participant(v10), P2=guest(v10), B1=Quiz B(v1); zero private leaks | 97 ms |
| `offline-reconnect-and-idempotent-retry` | PASS | P2 updates immediately; B1 receives nothing; P1 converges on reconnect; retry k1 causes no second mutation | P1 converged to counter=1 on reconnect; retry r2/k1 replayed with no duplicate mutation | 166 ms |
| `failure-injection-dropped-ack` | PASS | Command commits once while ack is dropped; retry with new requestId returns replayed=true | Dropped ack recovered via retry r-drop-2/k-drop-1; counter=3 (1 mutation) | 93 ms |
| `failure-injection-delayed-snapshot` | PASS | Delayed snapshot still converges cleanly | Snapshot received after 250ms delay; counter=3 | 332 ms |
| `failure-injection-duplicate-event` | PASS | Duplicate pulse.event is ignored without double-applying counter | Duplicate event ignored; counter=4 | 41 ms |
| `failure-injection-skipped-update-gap-recovery` | PASS | Skipped update creates version gap; client requests snapshot and converges | Gap detected on P2; snapshot recovered counter=6 | 69 ms |
| `access-revocation-and-blocked-reconnect` | PASS | Revoked P1 receives pulse.access.ended, disconnects, and cannot reconnect or receive updates | P1 revoked (PULSE_NOT_AUTHORIZED); P2 reached counter=7 | 118 ms |
| `filtered-host-event-catchup` | PASS | Participant catches up across host-only version without snapshot or restricted data | P2 caught up to v18 via prevVisibleVersion=16 with 0 snapshots | 29 ms |
| `negative-proof-catches-cross-room-leak` | PASS | Suite detects intentional Quiz A -> Quiz B event leak | Detected intentional cross-room leak of quizId=A packet inside Quiz B viewer | 788 ms |
| `negative-proof-catches-stale-state` | PASS | Suite detects intentional stale snapshot state | Detected stale snapshot: H counter=2 vs P1 counter=1 | 813 ms |

### Browser Timing Summary

| Operation | Samples | p50 (ms) | p95 (ms) | p99 (ms) | Max (ms) |
|---|---|---|---|---|---|
| Join | 8 | 164 | 213 | 213 | 213 |
| Ack | 1 | 19 | 19 | 19 | 19 |
| Reconnect | 1 | 54 | 54 | 54 | 54 |

## Transport Load Smoke Test (`scripted`)

- **Target URL:** `http://127.0.0.1:53627`
- **Configuration:** 3 rooms × 10 clients/room (30 planned), ramp 2s, reconnectRate 0.2, 3 mutations/room
- **Actual Concurrency Reached:** 30
- **Join Success / Failed:** 30 / 0
- **Reconnect Success / Failed:** 6 / 0 (attempted: 6)
- **Failed Requests:** 0
- **Mutations (Expected / Observed / Duplicate):** 9 / 9 / 0
- **Missed Updates:** 0
- **Server Resources:** RSS 224.6 MB, Heap 63.7 MB
- **Redis Latency:** unavailable

| Metric | Samples | p50 (ms) | p95 (ms) | p99 (ms) | Max (ms) |
|---|---|---|---|---|---|
| Join | 30 | 10.38 | 32.35 | 35.8 | 35.8 |
| Ack | 9 | 15.16 | 20.93 | 20.93 | 20.93 |
| Reconnect | 6 | 51.91 | 55.09 | 55.09 | 55.09 |

## Untested Scale & Environment Gaps

- 3 rooms x 500 clients over 30s was not executed in this quick run (pass --with-scale or run `pnpm test:pulse:load:500x3`).
- Integrated Phase 4.1-4.4 server deployment was not targeted in this run; results reflect the scripted Socket.IO server.
