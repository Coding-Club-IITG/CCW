import { io as createClient, type Socket as ClientSocket } from "socket.io-client";
import {
  startScriptedPulseServer,
  type ScriptedPulseServer,
} from "./scriptedServer";

export type LatencySummary = {
  count: number;
  minMs: number;
  avgMs: number;
  p50Ms: number;
  p95Ms: number;
  p99Ms: number;
  maxMs: number;
};

export type LoadDriverConfig = {
  targetUrl?: string;
  socketPath?: string;
  environment?: "scripted" | "integrated";
  rooms: number;
  clientsPerRoom: number;
  rampSeconds: number;
  reconnectRate: number;
  mutationsPerRoom: number;
};

export type LoadDriverResult = {
  environment: "scripted" | "integrated";
  targetUrl: string;
  config: Omit<LoadDriverConfig, "targetUrl">;
  startedAt: string;
  finishedAt: string;
  durationMs: number;
  plannedClients: number;
  actualConcurrencyReached: number;
  joinSuccess: number;
  joinFailed: number;
  reconnectAttempted: number;
  reconnectSuccess: number;
  reconnectFailed: number;
  failedRequests: number;
  expectedMutations: number;
  observedServerMutations: number | null;
  duplicateMutations: number;
  missedUpdates: number;
  latencies: {
    join: LatencySummary;
    ack: LatencySummary;
    reconnect: LatencySummary;
  };
  serverResources: {
    rssBytes: number;
    heapUsedBytes: number;
  } | null;
  redisLatencyMs: number | null;
};

export function summarizeLatencies(samples: number[]): LatencySummary {
  if (samples.length === 0) {
    return { count: 0, minMs: 0, avgMs: 0, p50Ms: 0, p95Ms: 0, p99Ms: 0, maxMs: 0 };
  }
  const sorted = [...samples].sort((a, b) => a - b);
  const pct = (p: number) =>
    sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))];
  const sum = sorted.reduce((acc, v) => acc + v, 0);
  return {
    count: sorted.length,
    minMs: Number(sorted[0].toFixed(2)),
    avgMs: Number((sum / sorted.length).toFixed(2)),
    p50Ms: Number(pct(50).toFixed(2)),
    p95Ms: Number(pct(95).toFixed(2)),
    p99Ms: Number(pct(99).toFixed(2)),
    maxMs: Number(sorted[sorted.length - 1].toFixed(2)),
  };
}

type SimClient = {
  roomId: string;
  actorId: string;
  socket: ClientSocket;
  joined: boolean;
  counter: number;
  version: number;
};

async function connectAndJoinClient(
  targetUrl: string,
  socketPath: string,
  quizId: string,
  actorId: string,
  timeoutMs = 15_000,
): Promise<{ client: SimClient; joinMs: number }> {
  const t0 = performance.now();
  const socket = createClient(targetUrl, {
    path: socketPath,
    transports: ["websocket"],
    reconnection: false,
    auth: { quizId, actorId },
  });

  const client: SimClient = {
    roomId: quizId,
    actorId,
    socket,
    joined: false,
    counter: 0,
    version: 0,
  };

  socket.on("pulse.snapshot", (snap: { version?: number; state?: { counter?: number } }) => {
    if (typeof snap.version === "number") client.version = snap.version;
    if (snap.state && typeof snap.state.counter === "number") {
      client.counter = snap.state.counter;
    }
  });

  socket.on(
    "pulse.event",
    (evt: { version?: number; type?: string; payload?: { value?: number } }) => {
      if (typeof evt.version === "number" && evt.version > client.version) {
        client.version = evt.version;
      }
      if (
        evt.type === "counter.incremented" &&
        evt.payload &&
        typeof evt.payload.value === "number"
      ) {
        client.counter = evt.payload.value;
      }
    },
  );

  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      socket.disconnect();
      reject(new Error(`Join timeout for ${quizId}/${actorId}`));
    }, timeoutMs);

    socket.once("connect_error", (err) => {
      clearTimeout(timer);
      reject(err);
    });

    socket.once("connect", () => {
      socket.emit("pulse.join", {
        type: "pulse.join",
        quizId,
        requestId: `r-join-${actorId}-${Date.now()}`,
      });
    });

    socket.on("pulse.ack", (ack: { ok?: boolean; error?: { code?: string } }) => {
      clearTimeout(timer);
      if (ack.ok) {
        client.joined = true;
        resolve();
      } else {
        reject(new Error(ack.error?.code ?? "JOIN_FAILED"));
      }
    });
  });

  return { client, joinMs: performance.now() - t0 };
}

export async function runPulseLoadDriver(
  config: LoadDriverConfig,
): Promise<LoadDriverResult> {
  const startedAt = new Date().toISOString();
  const tStart = performance.now();

  let ownedServer: ScriptedPulseServer | null = null;
  if (!config.targetUrl) {
    ownedServer = await startScriptedPulseServer({
      redisUrl: process.env.REDIS_URL,
    });
  }

  const targetUrl = config.targetUrl ?? ownedServer!.url;
  const socketPath = config.socketPath ?? "/api/pulse/socket";
  const environment =
    config.environment ?? (ownedServer ? "scripted" : "integrated");

  const joinLatencies: number[] = [];
  const ackLatencies: number[] = [];
  const reconnectLatencies: number[] = [];

  let joinSuccess = 0;
  let joinFailed = 0;
  let reconnectAttempted = 0;
  let reconnectSuccess = 0;
  let reconnectFailed = 0;
  let failedRequests = 0;
  let actualConcurrencyReached = 0;

  const hosts: SimClient[] = [];
  const allClients: SimClient[] = [];

  try {
    const roomIds = Array.from(
      { length: config.rooms },
      (_, i) => `load-room-${i + 1}`,
    );

    // Connect 1 host per room first
    for (const roomId of roomIds) {
      const { client } = await connectAndJoinClient(
        targetUrl,
        socketPath,
        roomId,
        "H",
      );
      hosts.push(client);
    }

    // Ramp up simulated participants across rooms
    const totalClients = config.rooms * config.clientsPerRoom;
    const rampMs = Math.max(0, config.rampSeconds * 1000);
    const batchSize = Math.max(1, Math.min(50, Math.ceil(totalClients / 20)));
    const totalBatches = Math.ceil(totalClients / batchSize);
    const batchDelayMs = totalBatches > 1 ? rampMs / totalBatches : 0;

    let spawned = 0;
    for (let b = 0; b < totalBatches; b += 1) {
      const batchPromises: Promise<void>[] = [];
      for (let k = 0; k < batchSize && spawned < totalClients; k += 1) {
        const idx = spawned;
        spawned += 1;
        const roomIdx = idx % config.rooms;
        const roomId = roomIds[roomIdx];
        const actorId = `load-${roomIdx + 1}-${idx}`;

        batchPromises.push(
          connectAndJoinClient(targetUrl, socketPath, roomId, actorId)
            .then(({ client, joinMs }) => {
              joinSuccess += 1;
              joinLatencies.push(joinMs);
              allClients.push(client);
              if (allClients.length > actualConcurrencyReached) {
                actualConcurrencyReached = allClients.length;
              }
            })
            .catch(() => {
              joinFailed += 1;
              failedRequests += 1;
            }),
        );
      }
      await Promise.all(batchPromises);
      if (batchDelayMs > 0 && b < totalBatches - 1) {
        await new Promise((r) => setTimeout(r, batchDelayMs));
      }
    }

    // Reconnect churn on configured fraction of clients
    const reconnectCount = Math.floor(
      allClients.length * Math.max(0, Math.min(1, config.reconnectRate)),
    );
    if (reconnectCount > 0) {
      await Promise.all(
        Array.from({ length: reconnectCount }, async (_, idx) => {
          const c = allClients[idx];
          reconnectAttempted += 1;
          c.socket.disconnect();
          try {
            const { client: nextClient, joinMs } = await connectAndJoinClient(
              targetUrl,
              socketPath,
              c.roomId,
              c.actorId,
            );
            reconnectSuccess += 1;
            reconnectLatencies.push(joinMs);
            allClients[idx] = nextClient;
          } catch {
            reconnectFailed += 1;
            failedRequests += 1;
            c.joined = false;
          }
        }),
      );
    }

    // Execute controlled counter mutations per room
    for (let m = 1; m <= config.mutationsPerRoom; m += 1) {
      await Promise.all(
        hosts.map(
          (host, idx) =>
            new Promise<void>((resolve) => {
              const reqId = `r-load-${idx}-${m}`;
              const key = `k-load-${idx}-${m}`;
              const t0 = performance.now();
              const timer = setTimeout(() => {
                failedRequests += 1;
                resolve();
              }, 10_000);

              const onAck = (ack: { requestId?: string; ok?: boolean }) => {
                if (ack.requestId !== reqId) return;
                clearTimeout(timer);
                host.socket.off("pulse.ack", onAck);
                if (ack.ok) {
                  ackLatencies.push(performance.now() - t0);
                } else {
                  failedRequests += 1;
                }
                resolve();
              };
              host.socket.on("pulse.ack", onAck);
              host.socket.emit("pulse.command", {
                type: "pulse.command",
                quizId: host.roomId,
                requestId: reqId,
                idempotencyKey: key,
                command: "counter.increment",
                payload: { delta: 1 },
              });
            }),
        ),
      );
    }

    // Grace window for final event propagation
    await new Promise((r) => setTimeout(r, 400));

    const expectedCounter = config.mutationsPerRoom;
    let missedUpdates = 0;
    for (const c of allClients) {
      if (c.joined && c.counter !== expectedCounter) {
        missedUpdates += 1;
      }
    }

    let serverResources: { rssBytes: number; heapUsedBytes: number } | null =
      null;
    let redisLatencyMs: number | null = null;
    let observedServerMutations: number | null = null;

    if (environment === "scripted") {
      try {
        const res = await fetch(`${targetUrl}/__test/state`);
        const json = (await res.json()) as {
          mutationCount?: number;
          resources?: { rssBytes: number; heapUsedBytes: number };
          redisLatencyMs?: number | null;
        };
        observedServerMutations =
          typeof json.mutationCount === "number" ? json.mutationCount : null;
        serverResources = json.resources ?? null;
        redisLatencyMs =
          typeof json.redisLatencyMs === "number" ? json.redisLatencyMs : null;
      } catch {
        // ignore if unavailable
      }
    }

    const expectedMutations = config.rooms * config.mutationsPerRoom;
    const duplicateMutations =
      observedServerMutations !== null
        ? Math.max(0, observedServerMutations - expectedMutations)
        : 0;

    return {
      environment,
      targetUrl,
      config: {
        socketPath,
        environment,
        rooms: config.rooms,
        clientsPerRoom: config.clientsPerRoom,
        rampSeconds: config.rampSeconds,
        reconnectRate: config.reconnectRate,
        mutationsPerRoom: config.mutationsPerRoom,
      },
      startedAt,
      finishedAt: new Date().toISOString(),
      durationMs: Math.round(performance.now() - tStart),
      plannedClients: totalClients,
      actualConcurrencyReached,
      joinSuccess,
      joinFailed,
      reconnectAttempted,
      reconnectSuccess,
      reconnectFailed,
      failedRequests,
      expectedMutations,
      observedServerMutations,
      duplicateMutations,
      missedUpdates,
      latencies: {
        join: summarizeLatencies(joinLatencies),
        ack: summarizeLatencies(ackLatencies),
        reconnect: summarizeLatencies(reconnectLatencies),
      },
      serverResources,
      redisLatencyMs,
    };
  } finally {
    for (const h of hosts) h.socket.disconnect();
    for (const c of allClients) c.socket.disconnect();
    if (ownedServer) {
      await ownedServer.close();
    }
  }
}

function parseArgs(argv: string[]): LoadDriverConfig & { reportPath?: string } {
  const isSmoke = argv.includes("--smoke");
  const getArg = (flag: string): string | undefined => {
    const idx = argv.indexOf(flag);
    return idx >= 0 && idx + 1 < argv.length ? argv[idx + 1] : undefined;
  };

  return {
    targetUrl: getArg("--target-url") ?? process.env.PULSE_TARGET_URL,
    socketPath: getArg("--socket-path") ?? process.env.PULSE_SOCKET_PATH ?? "/api/pulse/socket",
    environment:
      (getArg("--environment") as "scripted" | "integrated" | undefined) ??
      undefined,
    rooms: Number(getArg("--rooms") ?? "3"),
    clientsPerRoom: Number(
      getArg("--clients-per-room") ?? (isSmoke ? "10" : "500"),
    ),
    rampSeconds: Number(getArg("--ramp-seconds") ?? (isSmoke ? "2" : "30")),
    reconnectRate: Number(getArg("--reconnect-rate") ?? (isSmoke ? "0.2" : "0.1")),
    mutationsPerRoom: Number(getArg("--mutations") ?? (isSmoke ? "3" : "5")),
    reportPath: getArg("--report-path"),
  };
}

const isMain =
  typeof process !== "undefined" &&
  process.argv[1]?.endsWith("loadDriver.ts");

if (isMain) {
  const parsed = parseArgs(process.argv.slice(2));
  void runPulseLoadDriver(parsed).then((result) => {
    console.log(JSON.stringify(result, null, 2));
    if (
      result.joinFailed > 0 ||
      result.reconnectFailed > 0 ||
      result.duplicateMutations > 0 ||
      result.missedUpdates > 0
    ) {
      process.exitCode = 1;
    }
  });
}
