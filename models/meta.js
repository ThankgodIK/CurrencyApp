import mongoose from "mongoose";

const MetaSchema = new mongoose.Schema(
  {
    key: { type: String, required: true, unique: true },
    value: { type: String },
  },
  { collection: "meta", _id: false }
);

export default mongoose.models.Meta || mongoose.model("Meta", MetaSchema);
