import mongoose from "mongoose";

import { WEBRING_HANDLE, WEBRING_OUTCOMES } from "@/lib/constants";

const schema = new mongoose.Schema(
  {
    ownerId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      required: true,
    },
    handle: { type: String, match: WEBRING_HANDLE, required: true },
    url: { type: String, required: true },
    status: {
      type: String,
      enum: WEBRING_OUTCOMES,
      required: true,
      default: "pending",
    },
    reviewedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User" },
    reason: { type: String, maxlength: 500 },
  },
  { timestamps: true },
);
schema.index(
  { ownerId: 1 },
  { unique: true, partialFilterExpression: { status: "pending" } },
);
schema.index({ ownerId: 1, createdAt: -1, _id: -1 });
schema.index({ status: 1, createdAt: 1, _id: 1 });
export type WebringRequestRecord = mongoose.InferSchemaType<typeof schema>;
const WebringRequest =
  (mongoose.models.WebringRequest as
    mongoose.Model<WebringRequestRecord> | undefined) ||
  mongoose.model<WebringRequestRecord>("WebringRequest", schema);
export default WebringRequest;
