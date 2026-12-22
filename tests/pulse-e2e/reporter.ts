import { writeFile } from "node:fs/promises";
import type { BrowserSuiteResult } from "./browserSuite";
import { summarizeLatencies } from "./loadDriver";
import type { LoadDriverResult } from "./loadDriver";

export type CombinedPulseReport = {
  generatedAt: string;
  browserSuite: BrowserSuiteResult | null;
  loadSmoke: LoadDriverResult | null;
  loadScale: LoadDriverResult | null;
  untestedScaleNotes: string[];
};

export function formatPulseMarkdownReport(report: CombinedPulseReport): string {
  const lines: string[] = [];
  lines.push("# Pulse Phase 4 Verification & Transport Load Report");
  lines.push("");
  lines.push(`- **Generated at:** \`${report.generatedAt}\``);
  lines.push(
    "- **Notice:** Simulated/scripted server results are explicitly labeled `scripted` and do not establish integrated production deployment behavior until executed against the integrated Phase 4.1–4.4 server.",
  );
  lines.push("");

  if (report.browserSuite) {
    const b = report.browserSuite;
    lines.push(`## Browser Multi-Context Suite (\`${b.environment}\`)`);
    lines.push("");
    lines.push(`- **Target URL:** \`${b.targetUrl}\``);
    lines.push(`- **Overall Passed:** ${b.passed ? "PASS" : "FAIL"}`);
    lines.push(`- **Server Mutation Count:** ${b.serverMutationCount}`);
    lines.push(
      `- **Redis Latency:** ${b.redisLatencyMs !== null ? `${b.redisLatencyMs} ms` : "unavailable (in-memory store)"}`,
    );
    lines.push("");
    lines.push("| Scenario | Result | Expected | Observed | Duration |");
    lines.push("|---|---|---|---|---|");
    for (const c of b.checks) {
      lines.push(
        `| \`${c.name}\` | ${c.passed ? "PASS" : "FAIL"} | ${c.expected} | ${c.observed} | ${c.durationMs} ms |`,
      );
    }
    lines.push("");

    const joinSum = summarizeLatencies(b.timingsMs.join);
    const ackSum = summarizeLatencies(b.timingsMs.ack);
    const recSum = summarizeLatencies(b.timingsMs.reconnect);
    lines.push("### Browser Timing Summary");
    lines.push("");
    lines.push("| Operation | Samples | p50 (ms) | p95 (ms) | p99 (ms) | Max (ms) |");
    lines.push("|---|---|---|---|---|---|");
    lines.push(`| Join | ${joinSum.count} | ${joinSum.p50Ms} | ${joinSum.p95Ms} | ${joinSum.p99Ms} | ${joinSum.maxMs} |`);
    lines.push(`| Ack | ${ackSum.count} | ${ackSum.p50Ms} | ${ackSum.p95Ms} | ${ackSum.p99Ms} | ${ackSum.maxMs} |`);
    lines.push(`| Reconnect | ${recSum.count} | ${recSum.p50Ms} | ${recSum.p95Ms} | ${recSum.p99Ms} | ${recSum.maxMs} |`);
    lines.push("");
  }

  const renderLoadSection = (title: string, r: LoadDriverResult) => {
    lines.push(`## ${title} (\`${r.environment}\`)`);
    lines.push("");
    lines.push(`- **Target URL:** \`${r.targetUrl}\``);
    lines.push(
      `- **Configuration:** ${r.config.rooms} rooms × ${r.config.clientsPerRoom} clients/room (${r.plannedClients} planned), ramp ${r.config.rampSeconds}s, reconnectRate ${r.config.reconnectRate}, ${r.config.mutationsPerRoom} mutations/room`,
    );
    lines.push(`- **Actual Concurrency Reached:** ${r.actualConcurrencyReached}`);
    lines.push(`- **Join Success / Failed:** ${r.joinSuccess} / ${r.joinFailed}`);
    lines.push(
      `- **Reconnect Success / Failed:** ${r.reconnectSuccess} / ${r.reconnectFailed} (attempted: ${r.reconnectAttempted})`,
    );
    lines.push(`- **Failed Requests:** ${r.failedRequests}`);
    lines.push(
      `- **Mutations (Expected / Observed / Duplicate):** ${r.expectedMutations} / ${r.observedServerMutations ?? "n/a"} / ${r.duplicateMutations}`,
    );
    lines.push(`- **Missed Updates:** ${r.missedUpdates}`);
    if (r.serverResources) {
      lines.push(
        `- **Server Resources:** RSS ${(r.serverResources.rssBytes / (1024 * 1024)).toFixed(1)} MB, Heap ${(r.serverResources.heapUsedBytes / (1024 * 1024)).toFixed(1)} MB`,
      );
    }
    lines.push(
      `- **Redis Latency:** ${r.redisLatencyMs !== null ? `${r.redisLatencyMs} ms` : "unavailable"}`,
    );
    lines.push("");
    lines.push("| Metric | Samples | p50 (ms) | p95 (ms) | p99 (ms) | Max (ms) |");
    lines.push("|---|---|---|---|---|---|");
    for (const [label, s] of [
      ["Join", r.latencies.join],
      ["Ack", r.latencies.ack],
      ["Reconnect", r.latencies.reconnect],
    ] as const) {
      lines.push(
        `| ${label} | ${s.count} | ${s.p50Ms} | ${s.p95Ms} | ${s.p99Ms} | ${s.maxMs} |`,
      );
    }
    lines.push("");
  };

  if (report.loadSmoke) {
    renderLoadSection("Transport Load Smoke Test", report.loadSmoke);
  }
  if (report.loadScale) {
    renderLoadSection("Transport Load Scale Test (3 × 500)", report.loadScale);
  }

  if (report.untestedScaleNotes.length > 0) {
    lines.push("## Untested Scale & Environment Gaps");
    lines.push("");
    for (const note of report.untestedScaleNotes) {
      lines.push(`- ${note}`);
    }
    lines.push("");
  }

  return lines.join("\n");
}

export async function writePulseReport(
  pathPrefix: string,
  report: CombinedPulseReport,
) {
  await writeFile(`${pathPrefix}.json`, JSON.stringify(report, null, 2), "utf8");
  await writeFile(`${pathPrefix}.md`, formatPulseMarkdownReport(report), "utf8");
}
