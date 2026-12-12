import mongoose from "mongoose";

const schema = new mongoose.Schema(
  {
    _id: { type: String, required: true },
    position: { type: Number, required: true, default: 0 },
  },
  { versionKey: false },
);
type Counter = mongoose.InferSchemaType<typeof schema>;
const WebringCounter =
  (mongoose.models.WebringCounter as mongoose.Model<Counter> | undefined) ||
  mongoose.model<Counter>("WebringCounter", schema);
export default WebringCounter;
