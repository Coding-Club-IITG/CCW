import mongoose from "mongoose";

import { WEBRING_CHECKS, WEBRING_HANDLE } from "@/lib/constants";

// The owner's ID is primary key
// First submission holds a handle until review
const schema = new mongoose.Schema({
  _id: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true },
  handle: {
    type: String,
    match: WEBRING_HANDLE,
    required: true,
    unique: true,
    immutable: true,
  },
  pendingId: mongoose.Schema.Types.ObjectId,
  publicationId: mongoose.Schema.Types.ObjectId,
  position: { type: Number, unique: true, sparse: true },
  url: String,
  active: { type: Boolean, required: true, default: false },
  checkedAt: Date,
  checkedUrl: String,
  checkDay: String,
  result: { type: String, enum: WEBRING_CHECKS },
  failures: { type: Number, required: true, default: 0 },
});
schema.index({ active: 1, position: 1 });
export type WebringRecord = mongoose.InferSchemaType<typeof schema>;
const WebringEntry =
  (mongoose.models.WebringEntry as mongoose.Model<WebringRecord> | undefined) ||
  mongoose.model<WebringRecord>("WebringEntry", schema);
export default WebringEntry;
