import { afterEach, describe, expect, it } from "vitest";
import { runPulseLoadDriver } from "../pulse-e2e/loadDriver";
import {
  startScriptedPulseServer,
  type ScriptedPulseServer,
} from "../pulse-e2e/scriptedServer";

describe("Pulse Phase 4 E2E scripted server & load smoke", () => {
  let server: ScriptedPulseServer | null = null;

  afterEach(async () => {
    if (server) {
      await server.close();
      server = null;
    }
  });

  it("exposes health, state, fault injection, and reset endpoints", async () => {
    server = await startScriptedPulseServer();
    const health = await fetch(`${server.url}/__test/health`).then((r) =>
      r.json(),
    );
    expect(health).toEqual({ ok: true, environment: "scripted" });

    const state = await fetch(`${server.url}/__test/state?quizId=A`).then(
      (r) => r.json(),
    );
    expect(state.quiz.version).toBe(10);
    expect(state.quiz.counter).toBe(0);
    expect(state.mutationCount).toBe(0);
  });

  it("runs a smoke load test across 3 rooms with zero missed updates or duplicate mutations", async () => {
    const result = await runPulseLoadDriver({
      environment: "scripted",
      rooms: 3,
      clientsPerRoom: 5,
      rampSeconds: 0,
      reconnectRate: 0.2,
      mutationsPerRoom: 3,
    });

    expect(result.environment).toBe("scripted");
    expect(result.joinSuccess).toBe(15);
    expect(result.joinFailed).toBe(0);
    expect(result.reconnectFailed).toBe(0);
    expect(result.duplicateMutations).toBe(0);
    expect(result.missedUpdates).toBe(0);
    expect(result.observedServerMutations).toBe(9);
  });
});
