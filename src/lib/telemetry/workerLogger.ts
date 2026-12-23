import {
  createOpsLogger,
  LOG_EVENT_LEVELS,
} from "@coding-club-iitg/ops-logger";

import { sharedServerEnv } from "@/lib/env/shared";
import { installOpsLoggerSink } from "@/lib/telemetry/opsSink";

export const workerOpsLogger = createOpsLogger({
  project: "ccw",
  service: "ccw-worker",
  ingestionUrl: sharedServerEnv.OPS_LOG_INGEST_URL,
  secret: sharedServerEnv.OPS_LOG_INGEST_SECRET,
  enabled: sharedServerEnv.OPS_LOGGING_ENABLED,
  exportLevels: LOG_EVENT_LEVELS,
});

installOpsLoggerSink(workerOpsLogger);
