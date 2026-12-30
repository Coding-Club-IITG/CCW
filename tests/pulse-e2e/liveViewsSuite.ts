/**
 * Pulse 5.5 browser suite for the Host Control Centre, Presenter View and
 * Participant Live View.
 *
 * FIXTURE-ONLY: it drives the dev preview page (`/pulse/live-preview`), where
 * all four windows share one in-memory mock session. Its report is written to
 * `reports/live-views-fixture.*`, separate from the 4.5 live-service results.
 * The integrated run (a real host-paced MCQ) needs 5.1, 5.3 and 5.4 merged.
 *
 * Run: `pnpm test:pulse:live-views`. Starts `next dev` on a free port, or uses
 * `PULSE_PREVIEW_URL` (for example http://127.0.0.1:3000) when set.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { mkdir, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import path from "node:path";

import { chromium, type Browser, type Locator, type Page } from "playwright";

type Check = {
  name: string;
  expected: string;
  passed: boolean;
  detail: string;
  durationMs: number;
};

const REPORT_DIR = path.join(import.meta.dirname, "reports");
const SCREENSHOT_DIR = path.join(REPORT_DIR, "live-views");
const PRIVATE = [
  "ishaan.private@example.test",
  "meera.private@example.test",
  "SECRET-ROLL-4821",
  "SECRET-ROLL-1093",
  "asha.host@example.test",
  "registrationResponses",
];

async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      server.close(() =>
        typeof address === "object" && address
          ? resolve(address.port)
          : reject(new Error("no port")),
      );
    });
  });
}

async function startDevServer(): Promise<{ url: string; stop: () => void }> {
  const port = await freePort();
  const url = `http://127.0.0.1:${port}`;
  const child: ChildProcess = spawn(
    "pnpm",
    ["exec", "next", "dev", "-p", String(port), "-H", "127.0.0.1"],
    {
      env: {
        ...process.env,
        AUTH_SECRET: "test-auth-secret-at-least-32-characters",
        BASE_URL: url,
        TRUSTED_ORIGINS: url,
        AZURE_CLIENT_ID: "test-client-id",
        AZURE_CLIENT_SECRET: "test-client-secret",
        AZURE_TENANT_ID: "test-tenant-id",
        MONGODB_URI: "mongodb://127.0.0.1:27017/ccw-test-live-views",
        REDIS_URL: "redis://127.0.0.1:6379/15",
      },
      stdio: "ignore",
    },
  );
  const deadline = Date.now() + 120_000;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${url}/pulse/live-preview`);
      if (res.ok) return { url, stop: () => child.kill("SIGTERM") };
    } catch {
      // still starting
    }
    await new Promise((resolve) => setTimeout(resolve, 1_000));
  }
  child.kill("SIGTERM");
  throw new Error("next dev did not start within 120 s");
}

async function launch(): Promise<Browser> {
  for (const channel of [undefined, "chrome", "msedge"] as const) {
    try {
      return await chromium.launch({ headless: true, channel });
    } catch {
      // try the next browser
    }
  }
  throw new Error("Could not launch Chromium, Chrome or Edge for Playwright.");
}

async function open(page: Page, base: string, query: string) {
  await page.goto(`${base}/pulse/live-preview?${query}`);
  await page.waitForSelector('[data-ready="true"]', { timeout: 60_000 });
}

const VIEW_TEST_IDS: Record<string, string> = {
  "Host window": "pulse-host-control-centre",
  "Projector window": "pulse-presenter-display",
  "Participant A": "pulse-participant-live",
  "Participant B": "pulse-participant-live",
};

/** The view inside a preview window, without its payload inspector or test toolbar. */
function windowOf(page: Page, label: string): Locator {
  return page
    .getByRole("region", { name: label, exact: true })
    .getByTestId(VIEW_TEST_IDS[label]);
}

/** The preview window itself, including its test toolbar. */
function frameOf(page: Page, label: string): Locator {
  return page.getByRole("region", { name: label, exact: true });
}

async function payload(page: Page, testId: string): Promise<string> {
  return (await page.getByTestId(testId).textContent({ timeout: 5_000 })) ?? "";
}

function expectNoPrivate(label: string, json: string) {
  for (const secret of PRIVATE)
    if (json.includes(secret))
      throw new Error(`${label} payload leaked ${secret}`);
  if (/"correctOptions"/.test(json))
    throw new Error(`${label} payload has the answer key before reveal`);
}

async function phase(participant: Locator, expected: RegExp, timeout = 8_000) {
  const deadline = Date.now() + timeout;
  let current = "";
  while (Date.now() < deadline) {
    current =
      (await participant
        .getByTestId("answer-status")
        .getAttribute("data-phase")) ?? "";
    if (expected.test(current)) return current;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`answer phase stayed "${current}", expected ${expected}`);
}

async function click(scope: Locator, name: string) {
  const button = scope.getByRole("button", { name, exact: true });
  await button.waitFor();
  await button.click();
}

async function waitEnabled(scope: Locator, name: string) {
  await scope
    .getByRole("button", { name, exact: true })
    .and(scope.locator(":enabled"))
    .waitFor({
      timeout: 8_000,
    });
}

export async function runLiveViewsSuite() {
  const checks: Check[] = [];
  const server = process.env.PULSE_PREVIEW_URL
    ? { url: process.env.PULSE_PREVIEW_URL, stop: () => {} }
    : await startDevServer();
  const browser = await launch();
  await mkdir(SCREENSHOT_DIR, { recursive: true });

  async function check(
    name: string,
    expected: string,
    run: () => Promise<string>,
  ) {
    const started = performance.now();
    try {
      const detail = await run();
      checks.push({
        name,
        expected,
        passed: true,
        detail,
        durationMs: Math.round(performance.now() - started),
      });
    } catch (error) {
      checks.push({
        name,
        expected,
        passed: false,
        detail: error instanceof Error ? error.message : String(error),
        durationMs: Math.round(performance.now() - started),
      });
    }
  }

  try {
    await check(
      "example-timed-mcq",
      "host, projector and two participants: submit, unsent selection, pause, reconnect, resume, close, reveal",
      async () => {
        const page = await browser.newPage({
          viewport: { width: 1600, height: 1200 },
        });
        await open(page, server.url, "scenario=lobby&view=all");
        const host = windowOf(page, "Host window");
        const projector = windowOf(page, "Projector window");
        const ishaan = windowOf(page, "Participant A");
        const meera = windowOf(page, "Participant B");

        await click(host, "Start quiz");
        await waitEnabled(host, "Next slide");
        await click(host, "Next slide");
        await projector.getByText("Which cache write policy").first().waitFor();

        // Ishaan submits B; Meera only selects A.
        await ishaan.getByText("Write-through", { exact: true }).click();
        await click(ishaan, "Submit answer");
        await phase(ishaan, /^(editable|accepted)$/);
        await meera
          .getByText("Write-back with dirty bits tracked per cache line")
          .click();
        await phase(meera, /^draft$/);

        await waitEnabled(host, "Pause");
        await click(host, "Pause");
        await projector
          .getByRole("status")
          .filter({ hasText: "Paused" })
          .waitFor();
        const frozen = await projector.getByRole("timer").first().textContent();
        await page.waitForTimeout(1_500);
        if (
          (await projector.getByRole("timer").first().textContent()) !== frozen
        )
          throw new Error("countdown moved while paused");

        // Payloads before reveal carry no private fields or answer key.
        for (const [label, id] of [
          ["projector", "payload-projector"],
          ["participant A", "payload-participant-a"],
          ["participant B", "payload-participant-b"],
        ] as const)
          expectNoPrivate(label, await payload(page, id));

        // Reconnect Ishaan: the accepted answer comes back from the snapshot.
        await frameOf(page, "Participant A")
          .getByTestId("participant-a-drop")
          .click();
        await ishaan.getByText(/Reconnecting…/).waitFor();
        if (await ishaan.locator("fieldset:enabled").count())
          throw new Error("answers stay enabled while reconnecting");
        await frameOf(page, "Participant A")
          .getByTestId("participant-a-restore")
          .click();
        await ishaan
          .getByTestId("saved-answer")
          .filter({ hasText: "B" })
          .waitFor();

        await waitEnabled(host, "Resume");
        await click(host, "Resume");
        await waitEnabled(host, "Close responses");
        await click(host, "Close responses");
        await meera
          .getByText("Responses are closed. Your selection was not sent.")
          .waitFor();
        await ishaan
          .getByText("Responses are closed. Your answer: B.")
          .waitFor();

        await waitEnabled(host, "Reveal answer");
        await click(host, "Reveal answer");
        await waitEnabled(host, "Show results");
        await click(host, "Show results");
        await waitEnabled(host, "Show leaderboard");
        await click(host, "Show leaderboard");

        await ishaan.getByText("Correct!").waitFor();
        await meera.getByText("You didn't answer this one.").waitFor();
        await projector.getByText("1 (100%)").waitFor();
        const board =
          (await projector
            .getByRole("region", { name: "Leaderboard" })
            .textContent()) ?? "";
        if (
          !/Ishaan#4821.*100 pts/.test(board) ||
          !/Meera#1093.*0 pts/.test(board)
        )
          throw new Error(`unexpected leaderboard: ${board}`);

        // Completion.
        await waitEnabled(host, "Lock interaction");
        await click(host, "Lock interaction");
        await waitEnabled(host, "End quiz");
        await click(host, "End quiz");
        await page
          .getByRole("dialog")
          .getByRole("button", { name: "End quiz", exact: true })
          .click();
        await projector.getByText("Thanks for playing").waitFor();
        await ishaan.getByText("100 pts · #1").waitFor();
        await meera.getByText("0 pts · #2").waitFor();
        await host
          .getByTestId("host-status")
          .filter({ hasText: "Completed" })
          .waitFor();
        await page.close();
        return "accepted answer restored after reconnect; unsent selection earned 0; all views agree after reveal; completion shows final scores";
      },
    );

    await check(
      "answer-editing",
      "an accepted answer can be changed; the saved answer and the unsent edit are shown apart",
      async () => {
        const page = await browser.newPage({
          viewport: { width: 1600, height: 1200 },
        });
        await open(page, server.url, "scenario=live-question&view=all");
        const ishaan = windowOf(page, "Participant A");
        await ishaan.getByText("Write-through", { exact: true }).click();
        await click(ishaan, "Submit answer");
        await phase(ishaan, /^editable$/);
        await ishaan
          .getByText("Write-around, which bypasses the cache on writes", {
            exact: true,
          })
          .click();
        await ishaan
          .getByTestId("saved-answer")
          .filter({ hasText: "B" })
          .waitFor();
        await ishaan
          .getByTestId("unsent-answer")
          .filter({ hasText: "C" })
          .waitFor();
        await phase(ishaan, /^draft$/);
        await click(ishaan, "Update answer");
        await phase(ishaan, /^editable$/);
        await ishaan
          .getByTestId("saved-answer")
          .filter({ hasText: "C" })
          .waitFor();
        if (await ishaan.getByTestId("unsent-answer").count())
          throw new Error(
            "unsent edit still shown after the update was accepted",
          );
        const counts = (await payload(page, "payload-host")).replace(/\s/g, "");
        if (!counts.includes('"optionCounts":{"0":0,"1":0,"2":1,"3":0}'))
          throw new Error("host counts do not show the edited answer only");
        await page.close();
        return "B accepted, C shown as unsent, update accepted; host counts C once";
      },
    );

    await check(
      "expiry-closes-answers",
      "when the question timer runs out, answering closes and an unsent selection stays unsent",
      async () => {
        const page = await browser.newPage({
          viewport: { width: 1600, height: 1200 },
        });
        await open(page, server.url, "scenario=live-question&view=all");
        const ishaan = windowOf(page, "Participant A");
        const meera = windowOf(page, "Participant B");
        await meera.getByTestId("unsent-answer").waitFor();
        await meera
          .getByText("Responses are closed. Your selection was not sent.")
          .waitFor({ timeout: 30_000 });
        if (await meera.getByRole("button", { name: "Submit answer" }).count())
          throw new Error("submit is still offered after expiry");
        if (await ishaan.locator("fieldset:enabled").count())
          throw new Error("options are still enabled after expiry");
        await ishaan
          .getByText("Responses are closed.", { exact: true })
          .waitFor();
        await page.close();
        return "answers closed at 0:00; the draft was never sent";
      },
    );

    await check(
      "lost-reply-recorded-once",
      "after a lost acknowledgement the answer is confirmed from server state and recorded once",
      async () => {
        const page = await browser.newPage({
          viewport: { width: 1600, height: 1200 },
        });
        await open(page, server.url, "scenario=live-question&view=all");
        const ishaan = windowOf(page, "Participant A");
        await frameOf(page, "Participant A")
          .getByTestId("participant-a-lose-reply")
          .click();
        await ishaan.getByText("Write-through", { exact: true }).click();
        await click(ishaan, "Submit answer");
        await phase(ishaan, /^(editable|accepted)$/);
        const hostPayload = await payload(page, "payload-host");
        if (
          !/"optionCounts":\s*{[^}]*"1":\s*1/.test(
            hostPayload.replace(/\n/g, ""),
          )
        )
          throw new Error("host does not see exactly one answer for B");
        await page.close();
        return "accepted from the server's state; host counts one answer";
      },
    );

    await check(
      "slide-change-clears-drafts",
      "a draft on one slide does not follow the participant to the next",
      async () => {
        const page = await browser.newPage({
          viewport: { width: 1600, height: 1200 },
        });
        await open(page, server.url, "scenario=live-question&view=all");
        const host = windowOf(page, "Host window");
        const meera = windowOf(page, "Participant B");
        await meera.getByTestId("unsent-answer").waitFor();
        await click(host, "Close responses");
        await waitEnabled(host, "Next slide");
        await click(host, "Next slide");
        await meera
          .getByText(
            "Which of these scheduling algorithms can cause starvation?",
          )
          .waitFor();
        if (await meera.getByTestId("unsent-answer").count())
          throw new Error("old draft is still shown on the new slide");
        if ((await meera.locator("input:checked").count()) !== 0)
          throw new Error("an option is still selected on the new slide");
        if ((await meera.locator('input[type="checkbox"]').count()) !== 4)
          throw new Error("multi-select question did not render checkboxes");
        await page.close();
        return "new slide starts empty with checkboxes";
      },
    );

    await check(
      "handoff-and-loss-of-control",
      "after a hand-off the former presenter's controls are disabled",
      async () => {
        const page = await browser.newPage({
          viewport: { width: 1600, height: 1200 },
        });
        await open(page, server.url, "scenario=live-question&view=all");
        const host = windowOf(page, "Host window");
        await host.getByLabel("Hand off to").selectOption("host-ravi");
        await click(host, "Hand off");
        await host
          .getByTestId("host-presenter")
          .filter({ hasText: "Ravi (co-host) has control" })
          .waitFor();
        await host.getByText("Co-host view").waitFor();
        if (
          await host
            .getByRole("button", { name: "Pause", exact: true })
            .isEnabled()
        )
          throw new Error("former presenter can still pause");
        if (
          await host
            .getByRole("button", { name: "Claim control", exact: true })
            .isEnabled()
        )
          throw new Error("claim is enabled while another host presents");
        await page.close();
        return "controls disabled; claim blocked while Ravi presents";
      },
    );

    await check(
      "keyboard-answer",
      "a participant can answer with the keyboard alone",
      async () => {
        const page = await browser.newPage({
          viewport: { width: 390, height: 844 },
        });
        await open(
          page,
          server.url,
          "scenario=live-question&view=participant-a",
        );
        await page.locator('input[type="radio"]').first().focus();
        await page.keyboard.press("ArrowDown");
        await page.keyboard.press("Tab");
        await page.keyboard.press("Enter");
        const participant = page.getByTestId("pulse-participant-live");
        await phase(participant, /^(editable|accepted)$/);
        await participant
          .getByTestId("saved-answer")
          .filter({ hasText: "B" })
          .waitFor();
        await page.close();
        return "arrow keys select, Enter submits";
      },
    );

    await check("screenshots", "phone and projector screenshots", async () => {
      const shots: string[] = [];
      for (const [scenario, view, viewport] of [
        ["lobby", "projector", { width: 1920, height: 1080 }],
        ["live-question", "projector", { width: 1920, height: 1080 }],
        ["revealed", "projector", { width: 1920, height: 1080 }],
        ["completed", "projector", { width: 1920, height: 1080 }],
        ["live-question", "participant-b", { width: 390, height: 844 }],
        ["paused", "participant-a", { width: 390, height: 844 }],
        ["locked", "participant-b", { width: 390, height: 844 }],
        ["revealed", "participant-a", { width: 390, height: 844 }],
        ["live-question", "host", { width: 1440, height: 1000 }],
      ] as const) {
        for (const mode of view.startsWith("participant") &&
        scenario === "live-question"
          ? ["full-prompt", "answer-controller"]
          : ["full-prompt"]) {
          const page = await browser.newPage({ viewport });
          await open(
            page,
            server.url,
            `scenario=${scenario}&view=${view}&mode=${mode}`,
          );
          await page.waitForTimeout(300);
          const file = `${scenario}-${view}${mode === "full-prompt" ? "" : `-${mode}`}.png`;
          await page.screenshot({ path: path.join(SCREENSHOT_DIR, file) });
          shots.push(file);
          await page.close();
        }
      }
      return shots.join(", ");
    });
  } finally {
    await browser.close();
    server.stop();
  }

  const passed = checks.every((entry) => entry.passed);
  const report = {
    suite: "pulse-5.5-live-views",
    environment: "fixture",
    passed,
    checks,
  };
  await writeFile(
    path.join(REPORT_DIR, "live-views-fixture.json"),
    `${JSON.stringify(report, null, 2)}\n`,
  );
  await writeFile(
    path.join(REPORT_DIR, "live-views-fixture.md"),
    [
      "# Pulse 5.5 live views (fixture-only)",
      "",
      "Mock session in the dev preview; no live services. Not a substitute for the integrated run.",
      "",
      "| Check | Expected | Result | Observed |",
      "| --- | --- | --- | --- |",
      ...checks.map(
        (entry) =>
          `| ${entry.name} | ${entry.expected} | ${entry.passed ? "pass" : "FAIL"} | ${entry.detail.replace(/\|/g, "/")} |`,
      ),
      "",
    ].join("\n"),
  );
  return report;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  runLiveViewsSuite()
    .then((report) => {
      for (const entry of report.checks)
        console.log(
          `${entry.passed ? "PASS" : "FAIL"} ${entry.name}: ${entry.detail}`,
        );
      process.exit(report.passed ? 0 : 1);
    })
    .catch((error) => {
      console.error(error);
      process.exit(1);
    });
}
