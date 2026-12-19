import { randomInt } from "node:crypto";
import mongoose from "mongoose";

import { err, ok, validationError, type AppResult } from "@/lib/api/result";
import dbConnect from "@/lib/mongodb";
import {
  PULSE_DEFAULT_ALLOW_LATE_JOIN,
  PULSE_DEFAULT_MAX_PARTICIPANTS,
  PULSE_DISPLAY_NAME_MAX_LENGTH,
  PULSE_REGISTRATION_ATTEMPTS,
  PULSE_VISIBLE_SUFFIX_DIGITS,
  normalizeRoomCode,
} from "@/lib/pulse/constants";
import type { PulseParticipantIdentity } from "@/lib/pulse/participantAuth";
import {
  pulseRegistrationAnswersSchema,
  pulseRegistrationFieldsSchema,
} from "@/lib/pulse/registrationSchemas";
import {
  resolvePulseEntry,
  type PulseEntryState,
} from "@/lib/pulse/roomLookup";
import PulseParticipant from "@/models/PulseParticipant";
import PulseQuiz, { type PulseQuizRecord } from "@/models/PulseQuiz";

export type PulseRegistrationDto = {
  visibleName: string;
  entry: Exclude<PulseEntryState, "pre_lobby" | "registration">;
  alreadyRegistered: boolean;
};

// Same rules as `resolvePulseEntry`, as a filter: the capacity check and the
// increment are one atomic update, so concurrent registrations can't overshoot.
const openForRegistration: mongoose.QueryFilter<PulseQuizRecord> = {
  $or: [
    { status: "lobby_open" },
    {
      status: "live",
      "registration.allowLateJoin": PULSE_DEFAULT_ALLOW_LATE_JOIN
        ? { $ne: false }
        : true,
    },
  ],
  "registration.allowIITGAccounts": { $ne: false },
  $expr: {
    $lt: [
      { $ifNull: ["$participantCount", 0] },
      {
        $ifNull: [
          "$registration.maxParticipants",
          PULSE_DEFAULT_MAX_PARTICIPANTS,
        ],
      },
    ],
  },
};

class RegistrationRace extends Error {}

const isDuplicateKey = (error: unknown) =>
  (error as { code?: unknown } | null)?.code === 11000;

const randomSuffix = () =>
  `#${randomInt(0, 10 ** PULSE_VISIBLE_SUFFIX_DIGITS)
    .toString()
    .padStart(PULSE_VISIBLE_SUFFIX_DIGITS, "0")}`;

export function participantDisplayName(name: string) {
  const clean = name
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, PULSE_DISPLAY_NAME_MAX_LENGTH)
    .replace(/[\uD800-\uDBFF]$/, "")
    .trim();
  return clean || "Participant";
}

/**
 * Registers an authenticated IITG participant, or returns their existing
 * registration. Registration is final; a host-removed participant may register
 * again and keeps their record and visible label.
 */
export async function registerPulseParticipant(input: {
  roomCode: string;
  identity: PulseParticipantIdentity;
  answers: unknown;
}): Promise<AppResult<PulseRegistrationDto>> {
  const code = normalizeRoomCode(input.roomCode);
  if (!code) return err("NOT_FOUND", "Invalid room code");
  await dbConnect();

  // Each pass re-reads state, so a lost race resolves to the real outcome:
  // the existing registration, a full quiz, or closed registration.
  for (let attempt = 0; attempt < PULSE_REGISTRATION_ATTEMPTS; attempt++) {
    const quiz = await PulseQuiz.findOne({ roomCode: code })
      .select("status registration participantCount")
      .lean();
    if (!quiz) return err("NOT_FOUND", "Invalid room code");
    const existing = await PulseParticipant.findOne({
      quizId: quiz._id,
      "identity.iitgUserId": input.identity.iitgUserId,
    })
      .select("identity.visibleName identity.visibleSuffix state")
      .lean();

    const entry = resolvePulseEntry(quiz, existing?.state ?? undefined);
    if (!entry.ok) return entry;
    if (entry.data === "pre_lobby")
      return err("CONFLICT", "Registration has not opened yet");
    if (entry.data !== "registration")
      return ok({
        visibleName: existing!.identity.visibleName,
        entry: entry.data,
        alreadyRegistered: true,
      });

    // Definitions are frozen once the lobby opens, so reading them outside the
    // transaction is safe.
    const fields = pulseRegistrationFieldsSchema.safeParse(
      quiz.registration?.fields ?? [],
    );
    if (!fields.success)
      return err(
        "SERVICE_UNAVAILABLE",
        "Registration is temporarily unavailable",
      );
    const answers = pulseRegistrationAnswersSchema(fields.data).safeParse(
      input.answers,
    );
    if (!answers.success) return validationError(answers.error);

    const displayName = participantDisplayName(input.identity.displayName);
    const session = await mongoose.startSession();
    try {
      const registered = await session.withTransaction(async () => {
        const reserved = await PulseQuiz.findOneAndUpdate(
          { $and: [{ _id: quiz._id }, openForRegistration] },
          { $inc: { participantCount: 1 } },
          { session, returnDocument: "after", projection: { status: 1 } },
        ).lean();
        if (!reserved) return null;
        const live = reserved.status === "live";

        if (existing) {
          const visibleName = displayName + existing.identity.visibleSuffix;
          const restored = await PulseParticipant.updateOne(
            {
              _id: existing._id,
              "state.removed": true,
              "state.blocked": { $ne: true },
            },
            {
              $set: {
                "identity.email": input.identity.email,
                "identity.displayName": displayName,
                "identity.visibleName": visibleName,
                registrationResponses: answers.data,
                registeredAt: new Date(),
                "state.registration": "registered",
                "state.removed": false,
              },
            },
            { session },
          );
          if (restored.modifiedCount !== 1) throw new RegistrationRace();
          return { visibleName, live };
        }

        const visibleSuffix = randomSuffix();
        const [created] = await PulseParticipant.create(
          [
            {
              quizId: quiz._id,
              identity: {
                type: "iitg",
                iitgUserId: input.identity.iitgUserId,
                email: input.identity.email,
                displayName,
                visibleSuffix,
                visibleName: displayName + visibleSuffix,
              },
              registrationResponses: answers.data,
            },
          ],
          { session },
        );
        return { visibleName: created.identity.visibleName, live };
      });

      // Not reserved: the next pass reports why (full, closed or ended).
      if (registered)
        return ok({
          visibleName: registered.visibleName,
          entry: registered.live ? "live" : "waiting",
          alreadyRegistered: false,
        });
    } catch (error) {
      // A duplicate user means a concurrent retry won, and is returned next pass;
      // a duplicate suffix draws a new one. The aborted transaction undid the
      // capacity reservation either way.
      if (!(error instanceof RegistrationRace) && !isDuplicateKey(error))
        throw error;
    } finally {
      await session.endSession();
    }
  }
  return err(
    "SERVICE_UNAVAILABLE",
    "Registration is temporarily unavailable. Please try again.",
  );
}
