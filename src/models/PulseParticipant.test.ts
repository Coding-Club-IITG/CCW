import mongoose from "mongoose";
import { describe, expect, it } from "vitest";

import PulseParticipant from "@/models/PulseParticipant";

const id = () => new mongoose.Types.ObjectId();

const base = (extra: Record<string, unknown> = {}) => ({
  quizId: id(),
  identity: {
    iitgUserId: "ms-subject-1",
    email: "student@iitg.ac.in",
    displayName: "Student One",
    visibleSuffix: "#0001",
    visibleName: "Student One#0001",
  },
  ...extra,
});

describe("PulseParticipant schema", () => {
  it("accepts signed fractional totals and rejects nonfinite scores", async () => {
    const participant = new PulseParticipant(
      base({ result: { score: -27.5, finalScore: -10.25 } }),
    );
    await expect(participant.validate()).resolves.toBeUndefined();
    participant.result.score = Infinity;
    await expect(participant.validate()).rejects.toThrow();
  });

  it("applies default registration, removed, and blocked states", async () => {
    const participant = new PulseParticipant(base());
    await expect(participant.validate()).resolves.toBeUndefined();
    expect(participant.state?.registration).toBe("registered");
    expect(participant.state?.removed).toBe(false);
    expect(participant.state?.blocked).toBe(false);
    expect(participant.registrationResponses).toEqual({});
    expect(participant.registeredAt).toBeInstanceOf(Date);
  });

  it("normalizes participant email to lowercase", async () => {
    const participant = new PulseParticipant(
      base({
        identity: {
          iitgUserId: "ms-subject-2",
          email: "  Student@IITG.AC.IN  ",
          displayName: "Student Two",
          visibleSuffix: "#0002",
          visibleName: "Student Two#0002",
        },
      }),
    );
    await expect(participant.validate()).resolves.toBeUndefined();
    expect(participant.identity?.email).toBe("student@iitg.ac.in");
  });

  it("rejects unknown registration states and missing identity fields", async () => {
    await expect(
      new PulseParticipant(
        base({ state: { registration: "banned" } }),
      ).validate(),
    ).rejects.toThrow();

    await expect(
      new PulseParticipant({ quizId: id() }).validate(),
    ).rejects.toThrow();

    await expect(
      new PulseParticipant(
        base({ identity: { iitgUserId: "ms-3", email: "a@iitg.ac.in" } }),
      ).validate(),
    ).rejects.toThrow();
  });

  it("defines unique (quizId, identity.iitgUserId) and state/time indexes", () => {
    const indexes = PulseParticipant.schema.indexes();
    expect(indexes).toContainEqual([
      { quizId: 1, "identity.iitgUserId": 1 },
      expect.objectContaining({ unique: true }),
    ]);
    expect(indexes).toContainEqual([
      { quizId: 1, "state.blocked": 1, "state.removed": 1 },
      expect.anything(),
    ]);
    expect(indexes).toContainEqual([
      { quizId: 1, createdAt: 1 },
      expect.anything(),
    ]);
  });
});
