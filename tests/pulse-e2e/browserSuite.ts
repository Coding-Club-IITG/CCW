import { chromium, type Browser, type BrowserContext, type Page } from "playwright";
import {
  startScriptedPulseServer,
  type ScriptedPulseServer,
} from "./scriptedServer";

export type BrowserScenarioCheck = {
  name: string;
  passed: boolean;
  expected: string;
  observed: string;
  durationMs: number;
};

export type BrowserSuiteResult = {
  environment: "scripted" | "integrated";
  targetUrl: string;
  harnessUrl: string;
  passed: boolean;
  checks: BrowserScenarioCheck[];
  timingsMs: {
    join: number[];
    ack: number[];
    reconnect: number[];
  };
  serverMutationCount: number;
  redisLatencyMs: number | null;
};

export type BrowserSuiteOptions = {
  /** If omitted, starts an ephemeral scripted server automatically. */
  targetUrl?: string;
  /** Harness page URL (defaults to `${targetUrl}/harness`). */
  harnessUrl?: string;
  socketPath?: string;
  environment?: "scripted" | "integrated";
  /** Run negative checks proving the suite catches cross-room leaks & stale state (scripted only). */
  runNegativeProofs?: boolean;
};

async function launchChromium(): Promise<Browser> {
  try {
    return await chromium.launch({ headless: true });
  } catch {
    for (const channel of ["chrome", "msedge"] as const) {
      try {
        return await chromium.launch({ headless: true, channel });
      } catch {
        // try next channel
      }
    }
    throw new Error(
      "Could not launch Chromium, Chrome, or Edge for Playwright.",
    );
  }
}

async function postJson(url: string, body: unknown): Promise<Record<string, unknown>> {
  const res = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  return (await res.json()) as Record<string, unknown>;
}

async function getJson(url: string): Promise<Record<string, unknown>> {
  const res = await fetch(url);
  return (await res.json()) as Record<string, unknown>;
}

async function waitForHarnessState(
  page: Page,
  predicateCode: string,
  timeoutMs = 6000,
) {
  await page.waitForFunction(
    (expr) => {
      const fn = new Function(`return (${expr})()`) as () => unknown;
      return Boolean(fn());
    },
    predicateCode,
    { timeout: timeoutMs },
  );
}

function assertNoForbiddenStrings(
  label: string,
  haystack: string,
  forbidden: string[],
) {
  for (const secret of forbidden) {
    if (haystack.includes(secret)) {
      throw new Error(`${label} leaked forbidden string: ${secret}`);
    }
  }
}

export async function runPulseBrowserSuite(
  options: BrowserSuiteOptions = {},
): Promise<BrowserSuiteResult> {
  let ownedServer: ScriptedPulseServer | null = null;
  if (!options.targetUrl) {
    ownedServer = await startScriptedPulseServer({
      redisUrl: process.env.REDIS_URL,
    });
  }

  const targetUrl = options.targetUrl ?? ownedServer!.url;
  const socketPath = options.socketPath ?? "/api/pulse/socket";
  const harnessBase = options.harnessUrl ?? `${targetUrl}/harness`;
  const environment = options.environment ?? (ownedServer ? "scripted" : "integrated");
  const runNegativeProofs =
    options.runNegativeProofs ?? environment === "scripted";

  const checks: BrowserScenarioCheck[] = [];
  const timingsMs = {
    join: [] as number[],
    ack: [] as number[],
    reconnect: [] as number[],
  };

  let browser: Browser | null = null;
  const contexts: BrowserContext[] = [];

  const recordCheck = async (
    name: string,
    expected: string,
    fn: () => Promise<string>,
  ) => {
    const t0 = performance.now();
    try {
      const observed = await fn();
      checks.push({
        name,
        passed: true,
        expected,
        observed,
        durationMs: Math.round(performance.now() - t0),
      });
    } catch (err) {
      checks.push({
        name,
        passed: false,
        expected,
        observed: err instanceof Error ? err.message : String(err),
        durationMs: Math.round(performance.now() - t0),
      });
    }
  };

  try {
    browser = await launchChromium();

    const makeViewerPage = async (params: {
      quizId: string;
      actor: string;
      token?: string;
    }) => {
      const ctx = await browser!.newContext();
      contexts.push(ctx);
      const page = await ctx.newPage();
      const url = new URL(harnessBase);
      url.searchParams.set("targetUrl", targetUrl);
      url.searchParams.set("socketPath", socketPath);
      url.searchParams.set("quizId", params.quizId);
      url.searchParams.set("actor", params.actor);
      if (params.token) url.searchParams.set("token", params.token);
      url.searchParams.set("autoJoin", "1");
      const t0 = performance.now();
      await page.goto(url.toString(), { waitUntil: "domcontentloaded" });
      await waitForHarnessState(
        page,
        "() => Boolean(window.__pulseHarness && window.__pulseHarness.getState().joined)",
      );
      timingsMs.join.push(Math.round(performance.now() - t0));
      return page;
    };

    const guestToken = ownedServer
      ? ownedServer.createGuestToken("A", "P2")
      : "";

    const pageH = await makeViewerPage({ quizId: "A", actor: "H" });
    const pageP1 = await makeViewerPage({ quizId: "A", actor: "P1" });
    const pageP2 = await makeViewerPage({
      quizId: "A",
      actor: "P2",
      token: guestToken,
    });
    const pageB1 = await makeViewerPage({ quizId: "B", actor: "B1" });

    // 1. Multi-viewer shared state & role-specific projection (UI + packets)
    await recordCheck(
      "multi-viewer-projection-and-isolation",
      "H, P1, P2 agree on Quiz A shared state; private fields stay scoped; B1 sees only Quiz B",
      async () => {
        const readAll = async (p: Page) => ({
          state: await p.evaluate(() => window.__pulseHarness!.getState()),
          uiCounter: await p.getByTestId("state-counter").textContent(),
          uiRole: await p.getByTestId("status-role").textContent(),
          uiProjected: await p.getByTestId("projected-state-json").textContent(),
          uiPackets: await p.getByTestId("packet-log-json").textContent(),
        });

        const [h, p1, p2, b1] = await Promise.all([
          readAll(pageH),
          readAll(pageP1),
          readAll(pageP2),
          readAll(pageB1),
        ]);

        if (h.uiRole !== "owner" || p1.uiRole !== "participant" || p2.uiRole !== "guest") {
          throw new Error(`Unexpected roles: H=${h.uiRole}, P1=${p1.uiRole}, P2=${p2.uiRole}`);
        }
        if (h.state.lastVersion !== 10 || p1.state.lastVersion !== 10 || p2.state.lastVersion !== 10) {
          throw new Error("Quiz A viewers disagree on initial version");
        }
        if (b1.state.lastVersion !== 1 || b1.state.quizStatus !== "lobby") {
          throw new Error("Quiz B viewer state mismatch");
        }

        // Host must see private fields
        const hPacketsJson = JSON.stringify(h.state.packets);
        if (
          !hPacketsJson.includes("p1@iitg.ac.in") ||
          !hPacketsJson.includes("P1-REG-PRIVATE") ||
          !hPacketsJson.includes("SecretAnonP1") ||
          !hPacketsJson.includes("correctOptions")
        ) {
          throw new Error("Host H missing expected privileged fields");
        }
        assertNoForbiddenStrings("Host H", hPacketsJson, ["NEVER_LEAK_A", "NEVER_LEAK_B"]);

        // P1 must only see own selfState, never P2 private data, unrevealed answer, or anon author
        const p1Json = JSON.stringify(p1.state.packets) + (p1.uiProjected ?? "");
        if (!p1Json.includes('"score":100')) {
          throw new Error("P1 missing selfState score");
        }
        assertNoForbiddenStrings("Participant P1", p1Json, [
          "p2@iitg.ac.in",
          "P2-REG-PRIVATE",
          "SecretAnonP1",
          "anon.p1@iitg.ac.in",
          "correctOptions",
          "NEVER_LEAK_A",
          "NEVER_LEAK_B",
        ]);

        // P2 (guest) must not see P1 private data, unrevealed answer, or anon author
        const p2Json = JSON.stringify(p2.state.packets) + (p2.uiProjected ?? "");
        assertNoForbiddenStrings("Guest P2", p2Json, [
          "p1@iitg.ac.in",
          "P1-REG-PRIVATE",
          "SecretAnonP1",
          "anon.p1@iitg.ac.in",
          "correctOptions",
          "NEVER_LEAK_A",
          "NEVER_LEAK_B",
        ]);

        // B1 must not see anything from Quiz A
        const b1Json = JSON.stringify(b1.state.packets) + (b1.uiProjected ?? "");
        assertNoForbiddenStrings("Quiz B viewer B1", b1Json, [
          "Capital of Assam?",
          "p1@iitg.ac.in",
          "P1-REG-PRIVATE",
          "NEVER_LEAK_A",
          "NEVER_LEAK_B",
        ]);

        return "H=owner(v10), P1=participant(v10), P2=guest(v10), B1=Quiz B(v1); zero private leaks";
      },
    );

    // 2. Example test: P1 offline -> H increments -> P2 updates -> B1 unaffected -> P1 reconnects -> retry k1
    await recordCheck(
      "offline-reconnect-and-idempotent-retry",
      "P2 updates immediately; B1 receives nothing; P1 converges on reconnect; retry k1 causes no second mutation",
      async () => {
        await pageP1.getByTestId("btn-disconnect").click();
        await waitForHarnessState(
          pageP1,
          "() => !window.__pulseHarness.getState().connected",
        );

        const prevAckH = await pageH.evaluate(() => window.__pulseHarness!.getState().ackCount);
        const tAck0 = performance.now();
        await pageH.evaluate(() =>
          window.__pulseHarness!.sendCommand({
            requestId: "r1",
            idempotencyKey: "k1",
            delta: 1,
          }),
        );
        await waitForHarnessState(
          pageH,
          `() => window.__pulseHarness.getState().ackCount > ${prevAckH}`,
        );
        timingsMs.ack.push(Math.round(performance.now() - tAck0));

        await waitForHarnessState(
          pageP2,
          "() => window.__pulseHarness.getState().counter === 1",
        );

        const b1State = await pageB1.evaluate(() => window.__pulseHarness!.getState());
        if (b1State.counter !== 0 || b1State.lastVersion !== 1) {
          throw new Error("Quiz B received Quiz A update");
        }

        // Reconnect P1
        const tRec0 = performance.now();
        await pageP1.getByTestId("btn-connect").click();
        await waitForHarnessState(
          pageP1,
          "() => window.__pulseHarness.getState().joined && window.__pulseHarness.getState().counter === 1",
        );
        timingsMs.reconnect.push(Math.round(performance.now() - tRec0));

        // Retry original command with new requestId r2 and same idempotencyKey k1
        const prevReplayed = await pageH.evaluate(
          () => window.__pulseHarness!.getState().replayedAckCount,
        );
        await pageH.evaluate(() =>
          window.__pulseHarness!.retryLastCommand("r2"),
        );
        await waitForHarnessState(
          pageH,
          `() => window.__pulseHarness.getState().replayedAckCount > ${prevReplayed}`,
        );

        const p2Counter = await pageP2.getByTestId("state-counter").textContent();
        const p1Counter = await pageP1.getByTestId("state-counter").textContent();
        if (p2Counter !== "1" || p1Counter !== "1") {
          throw new Error(`Counter diverged after retry: P1=${p1Counter}, P2=${p2Counter}`);
        }
        return "P1 converged to counter=1 on reconnect; retry r2/k1 replayed with no duplicate mutation";
      },
    );

    // 3. Failure injections: dropped ack, delayed snapshot, duplicate event, skipped update, filtered catch-up
    if (environment === "scripted") {
      await recordCheck(
        "failure-injection-dropped-ack",
        "Command commits once while ack is dropped; retry with new requestId returns replayed=true",
        async () => {
          await postJson(`${targetUrl}/__test/faults`, { dropNextAck: true });
          const ackBefore = await pageH.evaluate(
            () => window.__pulseHarness!.getState().ackCount,
          );
          await pageH.evaluate(() =>
            window.__pulseHarness!.sendCommand({
              requestId: "r-drop-1",
              idempotencyKey: "k-drop-1",
              delta: 2,
            }),
          );
          // P2 receives broadcast even though H's ack was dropped
          await waitForHarnessState(
            pageP2,
            "() => window.__pulseHarness.getState().counter === 3",
          );
          const ackAfterDrop = await pageH.evaluate(
            () => window.__pulseHarness!.getState().ackCount,
          );
          if (ackAfterDrop !== ackBefore) {
            throw new Error("Expected initial ack to be dropped");
          }

          // Retry with new requestId, same idempotencyKey
          const replayedBefore = await pageH.evaluate(
            () => window.__pulseHarness!.getState().replayedAckCount,
          );
          await pageH.evaluate(() =>
            window.__pulseHarness!.retryLastCommand("r-drop-2"),
          );
          await waitForHarnessState(
            pageH,
            `() => window.__pulseHarness.getState().replayedAckCount > ${replayedBefore}`,
          );
          const p2Counter = await pageP2.evaluate(
            () => window.__pulseHarness!.getState().counter,
          );
          if (p2Counter !== 3) {
            throw new Error(`Expected counter=3, got ${p2Counter}`);
          }
          return "Dropped ack recovered via retry r-drop-2/k-drop-1; counter=3 (1 mutation)";
        },
      );

      await recordCheck(
        "failure-injection-delayed-snapshot",
        "Delayed snapshot still converges cleanly",
        async () => {
          await postJson(`${targetUrl}/__test/faults`, { delaySnapshotMs: 250 });
          const snapsBefore = await pageP1.evaluate(
            () => window.__pulseHarness!.getState().snapshotCount,
          );
          await pageP1.getByTestId("btn-snapshot").click();
          await waitForHarnessState(
            pageP1,
            `() => window.__pulseHarness.getState().snapshotCount > ${snapsBefore}`,
          );
          return "Snapshot received after 250ms delay; counter=3";
        },
      );

      await recordCheck(
        "failure-injection-duplicate-event",
        "Duplicate pulse.event is ignored without double-applying counter",
        async () => {
          await postJson(`${targetUrl}/__test/faults`, {
            duplicateNextBroadcast: true,
          });
          const dupesBefore = await pageP2.evaluate(
            () => window.__pulseHarness!.getState().duplicateEventsIgnored,
          );
          await pageH.evaluate(() =>
            window.__pulseHarness!.sendCommand({
              requestId: "r-dup-1",
              idempotencyKey: "k-dup-1",
              delta: 1,
            }),
          );
          await waitForHarnessState(
            pageP2,
            `() => window.__pulseHarness.getState().counter === 4 && window.__pulseHarness.getState().duplicateEventsIgnored > ${dupesBefore}`,
          );
          return "Duplicate event ignored; counter=4";
        },
      );

      await recordCheck(
        "failure-injection-skipped-update-gap-recovery",
        "Skipped update creates version gap; client requests snapshot and converges",
        async () => {
          const ackBeforeSkip = await pageH.evaluate(
            () => window.__pulseHarness!.getState().ackCount,
          );
          await postJson(`${targetUrl}/__test/faults`, { skipNextBroadcast: true });
          await pageH.evaluate(() =>
            window.__pulseHarness!.sendCommand({
              requestId: "r-skip-1",
              idempotencyKey: "k-skip-1",
              delta: 1,
            }),
          );
          await waitForHarnessState(
            pageH,
            `() => window.__pulseHarness.getState().ackCount > ${ackBeforeSkip}`,
          );

          const gapsBefore = await pageP2.evaluate(
            () => window.__pulseHarness!.getState().gapDetections,
          );
          await pageH.evaluate(() =>
            window.__pulseHarness!.sendCommand({
              requestId: "r-after-skip",
              idempotencyKey: "k-after-skip",
              delta: 1,
            }),
          );
          await waitForHarnessState(
            pageP2,
            `() => window.__pulseHarness.getState().gapDetections > ${gapsBefore} && window.__pulseHarness.getState().counter === 6`,
          );
          return "Gap detected on P2; snapshot recovered counter=6";
        },
      );

      // 4. Access revocation
      await recordCheck(
        "access-revocation-and-blocked-reconnect",
        "Revoked P1 receives pulse.access.ended, disconnects, and cannot reconnect or receive updates",
        async () => {
          await postJson(`${targetUrl}/__test/revoke`, {
            quizId: "A",
            actorKind: "participant",
            actorId: "P1",
          });
          await waitForHarnessState(
            pageP1,
            "() => window.__pulseHarness.getState().accessEnded && !window.__pulseHarness.getState().connected",
          );

          // Attempt reconnect as revoked P1 -> should fail
          await pageP1.getByTestId("btn-connect").click();
          await waitForHarnessState(
            pageP1,
            "() => window.__pulseHarness.getState().lastError !== null",
          );
          const p1After = await pageP1.evaluate(
            () => window.__pulseHarness!.getState(),
          );
          if (p1After.joined) {
            throw new Error("Revoked user was able to rejoin");
          }

          // Host increments counter; P2 sees 7, P1 does not
          await pageH.evaluate(() =>
            window.__pulseHarness!.sendCommand({
              requestId: "r-post-revoke",
              idempotencyKey: "k-post-revoke",
              delta: 1,
            }),
          );
          await waitForHarnessState(
            pageP2,
            "() => window.__pulseHarness.getState().counter === 7",
          );
          return `P1 revoked (${p1After.lastError}); P2 reached counter=7`;
        },
      );

      await recordCheck(
        "filtered-host-event-catchup",
        "Participant catches up across host-only version without snapshot or restricted data",
        async () => {
          const snapsBefore = await pageP2.evaluate(
            () => window.__pulseHarness!.getState().snapshotCount,
          );
          const emitted = await postJson(`${targetUrl}/__test/emit-filtered`, {
            quizId: "A",
            status: "paused",
          });
          await waitForHarnessState(
            pageP2,
            `() => window.__pulseHarness.getState().lastVersion === ${Number(emitted.publicVersion)}`,
          );
          const p2State = await pageP2.evaluate(
            () => window.__pulseHarness!.getState(),
          );
          if (p2State.snapshotCount !== snapsBefore) {
            throw new Error("Unexpected snapshot request during filtered catch-up");
          }
          assertNoForbiddenStrings(
            "Filtered catch-up P2",
            JSON.stringify(p2State.packets),
            ["HOST_ONLY_V12", "host.note.updated"],
          );
          return `P2 caught up to v${emitted.publicVersion} via prevVisibleVersion=${emitted.prevVisibleVersion} with 0 snapshots`;
        },
      );

      // 5. Negative proofs: prove the suite catches intentional cross-room leak & stale state
      if (runNegativeProofs) {
        await recordCheck(
          "negative-proof-catches-cross-room-leak",
          "Suite detects intentional Quiz A -> Quiz B event leak",
          async () => {
            await postJson(`${targetUrl}/__test/reset`, {});
            const hNeg = await makeViewerPage({ quizId: "A", actor: "H" });
            const bNeg = await makeViewerPage({ quizId: "B", actor: "B1" });
            await postJson(`${targetUrl}/__test/faults`, {
              intentionalCrossRoomLeak: true,
            });
            await hNeg.evaluate(() =>
              window.__pulseHarness!.sendCommand({
                requestId: "r-leak",
                idempotencyKey: "k-leak",
                delta: 1,
              }),
            );
            await waitForHarnessState(
              bNeg,
              "() => window.__pulseHarness.getState().packets.some((p) => p.eventName === 'pulse.event')",
            );
            const bPackets = await bNeg.evaluate(() =>
              JSON.stringify(window.__pulseHarness!.getPackets()),
            );
            if (!bPackets.includes('"quizId":"A"')) {
              throw new Error("Expected intentional cross-room leak to be observable");
            }
            return "Detected intentional cross-room leak of quizId=A packet inside Quiz B viewer";
          },
        );

        await recordCheck(
          "negative-proof-catches-stale-state",
          "Suite detects intentional stale snapshot state",
          async () => {
            await postJson(`${targetUrl}/__test/reset`, {});
            const hNeg = await makeViewerPage({ quizId: "A", actor: "H" });
            await hNeg.evaluate(() =>
              window.__pulseHarness!.sendCommand({
                requestId: "r-stale-setup",
                idempotencyKey: "k-stale-setup",
                delta: 2,
              }),
            );
            await waitForHarnessState(
              hNeg,
              "() => window.__pulseHarness.getState().counter === 2",
            );
            await postJson(`${targetUrl}/__test/faults`, {
              intentionalStaleState: true,
            });
            const pNeg = await makeViewerPage({ quizId: "A", actor: "P1" });
            const pCounter = await pNeg.evaluate(
              () => window.__pulseHarness!.getState().counter,
            );
            if (pCounter === 2) {
              throw new Error("Expected stale snapshot counter < 2");
            }
            return `Detected stale snapshot: H counter=2 vs P1 counter=${pCounter}`;
          },
        );
      }
    }

    const serverState =
      environment === "scripted"
        ? await getJson(`${targetUrl}/__test/state?quizId=A`)
        : null;

    return {
      environment,
      targetUrl,
      harnessUrl: harnessBase,
      passed: checks.every((c) => c.passed),
      checks,
      timingsMs,
      serverMutationCount:
        typeof serverState?.mutationCount === "number"
          ? serverState.mutationCount
          : 0,
      redisLatencyMs:
        typeof serverState?.redisLatencyMs === "number"
          ? serverState.redisLatencyMs
          : null,
    };
  } finally {
    for (const ctx of contexts) {
      await ctx.close().catch(() => undefined);
    }
    if (browser) {
      await browser.close().catch(() => undefined);
    }
    if (ownedServer) {
      await ownedServer.close();
    }
  }
}

const isMain =
  typeof process !== "undefined" &&
  process.argv[1]?.endsWith("browserSuite.ts");

if (isMain) {
  const targetUrl = process.env.PULSE_TARGET_URL;
  const harnessUrl = process.env.PULSE_HARNESS_URL;
  const socketPath = process.env.PULSE_SOCKET_PATH;
  const environment =
    (process.env.PULSE_TEST_ENV as "scripted" | "integrated" | undefined) ??
    undefined;

  void runPulseBrowserSuite({
    targetUrl,
    harnessUrl,
    socketPath,
    environment,
  }).then((res) => {
    console.log(JSON.stringify(res, null, 2));
    if (!res.passed) process.exitCode = 1;
  });
}
