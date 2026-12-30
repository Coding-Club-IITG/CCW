# Pulse Phase 5.5: Live host, presenter and participant views

- **Screens.** `/pulse/host/[quizId]/live` is the Host Control Centre
  (`PulseHostControlCentre`): status, room code, join link and QR, participant
  count, current presenter, slide position, timers, Claim/Release/Hand off, the
  host-paced actions and the 3.5 participant panel.
  `/pulse/host/[quizId]/present` is the projector display
  (`PulsePresenterDisplay`), joined with `presenterView: true`, so it renders
  only the presenter-view projection. A registered participant on `/pulse`
  switches to `PulseParticipantLive` once the room lookup returns `quizId`.
- **State.** All views read the 4.4 store through `readPulseLiveView`
  (`src/lib/pulse/live/liveView.ts`), which parses each field on its own and
  ignores what it can't read. Fields still to come from other phases:
  `activePresenterId`, `ownershipId`, `connectionId`, `slide`, `results`,
  `slideOrder` and `displayMode` (5.1); `timer` (5.2); `self.response` and
  `responsesOpen` (5.3). The question projection now includes
  `multipleAnswers`.
- **Answers.** `answerController.ts` keeps the local draft, the sent attempt
  and the server-accepted answer apart. A retry after a lost reply reuses the
  idempotency key; an edit gets a new one; nothing is accepted before the
  server confirms; a draft is never sent automatically; replies for an earlier
  slide are ignored and a slide change clears drafts. Answering also closes
  as soon as the countdown reaches zero on the device (`hasExpiredLocally`).
- **Host actions.** `hostControls.ts` maps each button to its 5.1 command,
  disables actions that would certainly be refused (with the reason), runs one
  action at a time with `expectedVersion`, and renews the presenter lease
  every 10 seconds. `sendCommand` accepts `expectedVersion`, and the 5.1
  commands are in the client permission table.
- **Countdowns.** Derived from server deadlines and the clock offset the store
  records from each snapshot (`serverClockOffsetMs`); they freeze on pause.
- **Fixtures.** `mockSession.ts` is an in-memory stand-in for 5.1–5.4 that
  projects each viewer through the real 4.2 projector. `fixtures.ts` drives it
  to lobby, live question, paused, pending submission, accepted, locked,
  revealed, reconnecting and completed. `/pulse/live-preview` (not available in
  production) is the fixture switcher; `pnpm test:pulse:live-views` runs the
  fixture-only browser suite.
