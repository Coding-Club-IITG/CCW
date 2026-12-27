import { NextRequest } from "next/server";
import { z } from "zod";

import { err, parseJson, type AppResult } from "@/lib/api/result";
import { pulseRoute } from "@/lib/api/pulse";
import { logger } from "@/lib/logger";
import { getPulseParticipantIdentity } from "@/lib/pulse/participantAuth";
import {
  registerPulseParticipant,
  type PulseRegistrationDto,
} from "@/lib/pulse/participantRegistration";
import { consumeParticipantLookupLimit } from "@/lib/pulse/roomLookupRateLimit";

// Answers are validated against the quiz's stored field definitions.
const bodySchema = z.strictObject({ answers: z.unknown() });

async function register(
  request: NextRequest,
  roomCode: string,
): Promise<AppResult<PulseRegistrationDto>> {
  const identity = await getPulseParticipantIdentity(request);
  if (!identity)
    return err("UNAUTHENTICATED", "Sign in with your IITG account to continue");
  try {
    if (!(await consumeParticipantLookupLimit(identity.iitgUserId)))
      return err(
        "RATE_LIMITED",
        "Too many attempts. Please try again shortly.",
      );
  } catch {
    logger.warn("Pulse participant limiter unavailable", {
      operation: "pulse_registration_limit",
    });
    return err(
      "SERVICE_UNAVAILABLE",
      "Registration is temporarily unavailable",
    );
  }

  const body = await parseJson(request, bodySchema);
  if (!body.ok) return body;
  return registerPulseParticipant({
    roomCode,
    identity,
    answers: body.data.answers ?? {},
  });
}

export async function POST(
  request: NextRequest,
  context: { params: Promise<{ roomCode: string }> },
) {
  const response = await pulseRoute(request, async () =>
    register(request, (await context.params).roomCode),
  );
  if (response.status === 429) response.headers.set("Retry-After", "60");
  return response;
}
