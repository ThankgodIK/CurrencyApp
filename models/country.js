import mongoose from "mongoose";

const CountrySchema = new mongoose.Schema(
  {
    name: { type: String, required: true, unique: true },
    capital: { type: String },
    region: { type: String },
    population: { type: Number, required: true },
    currency_code: { type: String },
    exchange_rate: { type: Number },
    estimated_gdp: { type: Number },
    flag_url: { type: String },
    last_refreshed_at: { type: Date },
  },
  {
    collection: "countries",
  }
);

export default mongoose.models.Country ||
  mongoose.model("Country", CountrySchema);
