import { mkdir } from "node:fs/promises";
import path from "node:path";
import { runPulseBrowserSuite } from "./browserSuite";
import { runPulseLoadDriver } from "./loadDriver";
import { writePulseReport, type CombinedPulseReport } from "./reporter";

async function main() {
  const argv = process.argv.slice(2);
  const withScale = argv.includes("--with-scale");
  const targetUrl = process.env.PULSE_TARGET_URL;
  const harnessUrl = process.env.PULSE_HARNESS_URL;
  const socketPath = process.env.PULSE_SOCKET_PATH ?? "/api/pulse/socket";
  const environment =
    (process.env.PULSE_TEST_ENV as "scripted" | "integrated" | undefined) ??
    (targetUrl ? "integrated" : "scripted");

  console.log("[1/3] Running Playwright multi-context browser suite...");
  const browserSuite = await runPulseBrowserSuite({
    targetUrl,
    harnessUrl,
    socketPath,
    environment,
  });

  console.log("[2/3] Running transport load smoke test (3 rooms x 10 clients)...");
  const loadSmoke = await runPulseLoadDriver({
    targetUrl,
    socketPath,
    environment,
    rooms: 3,
    clientsPerRoom: 10,
    rampSeconds: 2,
    reconnectRate: 0.2,
    mutationsPerRoom: 3,
  });

  let loadScale = null;
  const untestedScaleNotes: string[] = [];

  if (withScale) {
    console.log("[3/3] Running transport load scale test (3 rooms x 500 clients over 30s)...");
    loadScale = await runPulseLoadDriver({
      targetUrl,
      socketPath,
      environment,
      rooms: 3,
      clientsPerRoom: 500,
      rampSeconds: 30,
      reconnectRate: 0.1,
      mutationsPerRoom: 5,
    });
  } else {
    untestedScaleNotes.push(
      "3 rooms x 500 clients over 30s was not executed in this quick run (pass --with-scale or run `pnpm test:pulse:load:500x3`).",
    );
  }

  if (environment === "scripted") {
    untestedScaleNotes.push(
      "Integrated Phase 4.1-4.4 server deployment was not targeted in this run; results reflect the scripted Socket.IO server.",
    );
  }

  const report: CombinedPulseReport = {
    generatedAt: new Date().toISOString(),
    browserSuite,
    loadSmoke,
    loadScale,
    untestedScaleNotes,
  };

  const outDir = path.resolve("tests/pulse-e2e/reports");
  await mkdir(outDir, { recursive: true });
  const prefix = path.join(outDir, "latest");
  await writePulseReport(prefix, report);
  console.log(`Report written to ${prefix}.md and ${prefix}.json`);

  const ok =
    browserSuite.passed &&
    loadSmoke.joinFailed === 0 &&
    loadSmoke.missedUpdates === 0 &&
    loadSmoke.duplicateMutations === 0 &&
    (!loadScale ||
      (loadScale.joinFailed === 0 &&
        loadScale.missedUpdates === 0 &&
        loadScale.duplicateMutations === 0));

  if (!ok) {
    process.exitCode = 1;
  }
}

void main();
