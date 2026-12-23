import {
  attributesFromMetadata,
  type OpsLogger,
} from "@coding-club-iitg/ops-logger";

import { setOpsLogReporter } from "@/lib/telemetry/logger";

// Keep the Node-only SDK out of the logger shared with browser code
export function installOpsLoggerSink(
  logger: Pick<OpsLogger, "warn" | "error">,
) {
  setOpsLogReporter(({ level, message, metadata, error }) => {
    const attributes = attributesFromMetadata(metadata);
    logger[level](message, {
      ...(error !== undefined ? { error } : {}),
      ...(attributes ? { attributes } : {}),
    });
  });
}
