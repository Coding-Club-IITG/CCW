"use server";

import mongoose from "mongoose";
import { revalidatePath } from "next/cache";
import { headers } from "next/headers";
import { z } from "zod";

import { isHead } from "@/lib/access/roles";
import { defineAction } from "@/lib/actions/defineAction";
import { err, ok, type AppResult } from "@/lib/api/result";
import { objectIdParamsSchema } from "@/lib/api/schemas/boundary";
import { auditActor, insertAuditEvent } from "@/lib/audit";
import { auth } from "@/lib/auth/server";
import { WEBRING_HANDLE } from "@/lib/constants";
import { connectMongoDB } from "@/lib/db/mongodb";
import { publicWebsite } from "@/lib/webring/website";

import WebringCounter from "@/models/WebringCounter";
import WebringEntry from "@/models/WebringEntry";
import WebringRequest from "@/models/WebringRequest";

const submission = z.strictObject({
  handle: z
    .string()
    .trim()
    .toLowerCase()
    .regex(
      WEBRING_HANDLE,
      "Use 1-32 letters, digits, hyphens or underscores, starting with a letter or digit.",
    ),
  url: z
    .string()
    .trim()
    .max(2048)
    .refine(
      publicWebsite,
      "Enter a public HTTP or HTTPS homepage with a standard port.",
    ),
});

async function mutate(
  change: (session: mongoose.ClientSession) => Promise<AppResult<null>>,
) {
  await connectMongoDB();
  const result = await mongoose.connection.transaction(change);
  if (result.ok) {
    revalidatePath("/internal/dashboard");
    revalidatePath("/internal/webring");
    revalidatePath("/admin/webring");
    revalidatePath("/webring");
  }
  return result;
}

export const submitWebring = defineAction(
  "submitWebring",
  async (input: { handle: string; url: string }) => {
    const session = await auth.api.getSession({ headers: await headers() });
    if (!session) return err("UNAUTHENTICATED", "Sign in to submit a site.");
    const parsed = submission.safeParse(input);
    if (!parsed.success)
      return err("VALIDATION_ERROR", parsed.error.issues[0].message);
    const { handle, url } = parsed.data;
    const ownerId = session.user.id;
    return mutate(async () => {
      let entry = await WebringEntry.findById(ownerId);
      if (entry?.pendingId)
        return err("CONFLICT", "You already have a pending request.");
      if (entry && entry.handle !== handle)
        return err("CONFLICT", "Your approved handle is permanent.");
      if (entry?.active && entry.url === url)
        return err("CONFLICT", "That homepage is already live.");
      if (!entry) {
        if (await WebringEntry.exists({ handle }))
          return err("CONFLICT", "This handle is already reserved.");
        entry = new WebringEntry({ _id: ownerId, handle });
      }
      const request = new WebringRequest({ ownerId, handle, url });
      entry.pendingId = request._id;
      await entry.save();
      await request.save();
      return ok(null);
    });
  },
);

const decision = z.discriminatedUnion("decision", [
  objectIdParamsSchema.extend({ decision: z.literal("approve") }).strict(),
  objectIdParamsSchema
    .extend({
      decision: z.literal("reject"),
      reason: z.string().trim().min(1).max(500),
    })
    .strict(),
]);

export const reviewWebring = defineAction(
  "reviewWebring",
  async (input: z.infer<typeof decision>) => {
    const session = await auth.api.getSession({ headers: await headers() });
    if (!session) return err("UNAUTHENTICATED", "Sign in to review requests.");
    if (!isHead(session.user.access))
      return err("FORBIDDEN", "Only Heads and Admins can review sites.");
    const parsed = decision.safeParse(input);
    if (!parsed.success)
      return err(
        "VALIDATION_ERROR",
        "Provide a valid decision and a reason of up to 500 characters for rejection.",
      );
    const review = parsed.data;
    // Initialize outside the transaction so concurrent first approvals increment the same document
    if (review.decision === "approve") {
      await connectMongoDB();
      await WebringCounter.updateOne(
        { _id: "ring" },
        { $setOnInsert: { position: 0 } },
        { upsert: true },
      );
    }
    return mutate(async (transaction) => {
      const request = await WebringRequest.findById(review.id);
      if (!request) return err("NOT_FOUND", "Request not found.");
      if (request.status === "approved" && review.decision === "approve")
        return ok(null);
      if (request.status !== "pending")
        return err("CONFLICT", "This request is no longer pending.");
      const entry = await WebringEntry.findOne({
        _id: request.ownerId,
        pendingId: request._id,
        handle: request.handle,
      });
      if (!entry) return err("CONFLICT", "This request is no longer current.");
      const wasLive = entry.active;
      request.reviewedBy = new mongoose.Types.ObjectId(session.user.id);
      entry.pendingId = undefined;
      if (review.decision === "approve") {
        if (!entry.position) {
          const counter = await WebringCounter.findByIdAndUpdate(
            "ring",
            { $inc: { position: 1 } },
            { returnDocument: "after" },
          ).orFail();
          entry.position = counter.position;
        }
        entry.active = true;
        entry.url = request.url;
        entry.publicationId = request._id;
        entry.failures = 0;
        entry.result = undefined;
        entry.checkedAt = undefined;
        entry.checkedUrl = undefined;
        entry.checkDay = undefined;
        request.status = "approved";
        await entry.save();
      } else {
        request.status = "rejected";
        request.reason = review.reason;
        if (entry.position) await entry.save();
        else await entry.deleteOne();
      }
      await request.save();
      await insertAuditEvent(
        {
          actor: auditActor(session.user),
          category: "webring",
          action: review.decision === "approve" ? "publish" : "status_change",
          operation: "webring." + review.decision,
          target: {
            type: "WebringRequest",
            id: review.id,
            label: request.handle,
          },
          before: { status: "pending", active: wasLive },
          after: {
            status: request.status,
            active: entry.active,
            position: entry.position ?? null,
            ownerId: String(request.ownerId),
          },
        },
        transaction,
      );
      return ok(null);
    });
  },
);

export const leaveWebring = defineAction("leaveWebring", async () => {
  const session = await auth.api.getSession({ headers: await headers() });
  if (!session) return err("UNAUTHENTICATED", "Sign in to leave the webring.");
  const ownerId = session.user.id;
  return mutate(async () => {
    const entry = await WebringEntry.findOne({ _id: ownerId, active: true });
    if (!entry) return err("CONFLICT", "You have no active site.");
    if (entry.pendingId) {
      await WebringRequest.updateOne(
        { _id: entry.pendingId, ownerId, status: "pending" },
        { $set: { status: "cancelled" } },
      );
      entry.pendingId = undefined;
    }
    entry.active = false;
    await entry.save();
    await WebringRequest.create({
      ownerId,
      handle: entry.handle,
      url: entry.url!,
      status: "left",
    });
    return ok(null);
  });
});
