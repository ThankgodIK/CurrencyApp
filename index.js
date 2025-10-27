// index.js
import express from "express";
import dotenv from "dotenv";
import fetch from "node-fetch";
import mongoose from "mongoose";
import fs from "fs-extra";
import path from "path";
import { createCanvas } from "@napi-rs/canvas";

import Meta from "./models/meta.js";

dotenv.config();
const PORT = process.env.PORT || 3000;
const {
  MONGODB_URI,
  EXTERNAL_COUNTRIES_API,
  EXTERNAL_RATES_API,
  IMAGE_CACHE_PATH = "cache/summary.png",
  RANDOM_MIN = 1000,
  RANDOM_MAX = 2000,
} = process.env;

if (!MONGODB_URI) {
  console.error("MONGODB_URI is required in .env");
  process.exit(1);
}

await mongoose.connect(MONGODB_URI, {});

const app = express();
app.use(express.json());

/* ---------- Utilities ---------- */

function randInt(min, max) {
  return Math.floor(Math.random() * (max - min + 1)) + min;
}

function computeEstimatedGdp(population, exchangeRate) {
  if (population == null) return null;
  if (exchangeRate == null) return null;
  const m = randInt(Number(RANDOM_MIN), Number(RANDOM_MAX));
  return (Number(population) * m) / Number(exchangeRate);
}

async function fetchJsonOrThrow(url, name) {
  const res = await fetch(url, { timeout: 15000 });
  if (!res.ok) {
    const err = new Error(name);
    throw err;
  }
  return res.json();
}

/* ---------- Image generation ---------- */

async function generateSummaryImage(countriesPlain, lastRefreshedAt) {
  await fs.ensureDir(path.dirname(IMAGE_CACHE_PATH));
  const width = 1200,
    height = 630;
  const canvas = createCanvas(width, height);
  const ctx = canvas.getContext("2d");

  // Background
  ctx.fillStyle = "#0f172a";
  ctx.fillRect(0, 0, width, height);

  ctx.fillStyle = "#fff";
  ctx.font = "bold 36px Sans";
  ctx.fillText("Countries Summary", 40, 60);

  ctx.font = "20px Sans";
  ctx.fillStyle = "#e5e7eb";
  ctx.fillText(`Total countries: ${countriesPlain.length}`, 40, 110);
  ctx.font = "16px Sans";
  ctx.fillStyle = "#9ca3af";
  ctx.fillText(
    `Last refreshed: ${new Date(lastRefreshedAt).toISOString()}`,
    40,
    140
  );

  // Top 5 by estimated_gdp
  const top5 = countriesPlain
    .filter(
      (c) =>
        typeof c.estimated_gdp === "number" && !Number.isNaN(c.estimated_gdp)
    )
    .sort((a, b) => b.estimated_gdp - a.estimated_gdp)
    .slice(0, 5);

  ctx.fillStyle = "#fff";
  ctx.font = "22px Sans";
  ctx.fillText("Top 5 by estimated GDP", 40, 190);
  ctx.font = "18px Sans";
  let y = 230;
  top5.forEach((c, i) => {
    const label = `${i + 1}. ${c.name} — ${Number(
      c.estimated_gdp
    ).toLocaleString(undefined, { maximumFractionDigits: 2 })}`;
    ctx.fillText(label, 60, y);
    y += 34;
  });

  const buffer = canvas.toBuffer("image/png");
  await fs.writeFile(IMAGE_CACHE_PATH, buffer);
}

/* ---------- API Endpoints ---------- */

/**
 * POST /countries/refresh
 * - fetch external APIs
 * - stage into temporary collection (countries_staging)
 * - on success, replace main countries collection
 * - write meta last_refreshed_at and generate image
 */
app.post("/countries/refresh", async (req, res) => {
  try {
    // fetch both external sources first. If either fails -> 503, no DB writes.
    const [countries, ratesJson] = await Promise.all([
      fetchJsonOrThrow(EXTERNAL_COUNTRIES_API, "countries_api"),
      fetchJsonOrThrow(EXTERNAL_RATES_API, "rates_api"),
    ]);

    const rates = ratesJson?.rates || {};

    // Build staging docs in memory (do not touch DB yet)
    const now = new Date();
    const stagingDocs = [];
    for (const item of countries) {
      const name = item.name ?? null;
      const capital = item.capital ?? null;
      const region = item.region ?? null;
      const population = Number(item.population ?? 0);
      const flag_url = item.flag ?? null;

      let currency_code = null;
      let exchange_rate = null;
      let estimated_gdp = null;

      const currenciesArr = Array.isArray(item.currencies)
        ? item.currencies
        : [];
      if (
        currenciesArr.length > 0 &&
        currenciesArr[0] &&
        currenciesArr[0].code
      ) {
        currency_code = currenciesArr[0].code;
        if (Object.prototype.hasOwnProperty.call(rates, currency_code)) {
          exchange_rate = Number(rates[currency_code]);
          estimated_gdp = computeEstimatedGdp(population, exchange_rate);
        } else {
          exchange_rate = null;
          estimated_gdp = null;
        }
      } else {
        currency_code = null;
        exchange_rate = null;
        estimated_gdp = 0;
      }

      stagingDocs.push({
        name,
        capital,
        region,
        population,
        currency_code,
        exchange_rate,
        estimated_gdp,
        flag_url,
        last_refreshed_at: now,
      });
    }

    // Write staging collection: delete existing staging, insert new docs
    const stagingName = "countries_staging";
    const Staging = mongoose.connection.collection(stagingName);
    await Staging.deleteMany({});
    if (stagingDocs.length > 0) await Staging.insertMany(stagingDocs);

    // Replace main collection atomically-ish: delete all countries then bulk copy from staging
    const mainColl = mongoose.connection.collection("countries");
    // Keep a backup: copy main to countries_backup (optional)
    // Perform replacement
    await mainColl.deleteMany({});
    if (stagingDocs.length > 0) {
      // Insert stagingDocs into main collection
      await mainColl.insertMany(stagingDocs);
    }

    // Update meta last_refreshed_at
    await Meta.updateOne(
      { key: "last_refreshed_at" },
      { $set: { value: now.toISOString() } },
      { upsert: true }
    );

    // Generate image from the main collection data (pull plain objects)
    const allCountriesCursor = await mainColl.find({});
    const allCountries = await allCountriesCursor.toArray();
    await generateSummaryImage(allCountries, now);

    return res.status(200).json({
      total: allCountries.length,
      last_refreshed_at: now.toISOString(),
    });
  } catch (err) {
    // External API errors should use message we threw in fetchJsonOrThrow
    if (err.message === "countries_api" || err.message === "rates_api") {
      const details =
        err.message === "countries_api"
          ? "Could not fetch data from Countries API"
          : "Could not fetch data from Rates API";
      return res
        .status(503)
        .json({ error: "External data source unavailable", details });
    }
    console.error(err);
    return res.status(500).json({ error: "Internal server error" });
  }
});

/**
 * GET /countries
 * ?region=Africa&currency=NGN&sort=gdp_desc
 */
app.get("/countries", async (req, res) => {
  try {
    const { region, currency, sort } = req.query;
    const filter = {};
    if (region) filter.region = region;
    if (currency) filter.currency_code = currency;

    const sortOption = {};
    if (sort === "gdp_desc") sortOption.estimated_gdp = -1;
    if (sort === "gdp_asc") sortOption.estimated_gdp = 1;

    const docs = await mongoose.connection
      .collection("countries")
      .find(filter)
      .sort(sortOption)
      .toArray();
    return res.json(docs);
  } catch (err) {
    console.error(err);
    return res.status(500).json({ error: "Internal server error" });
  }
});

/**
 * GET /countries/:name
 * Case-sensitive name match per spec; if desired, switch to case-insensitive.
 */
app.get("/countries/:name", async (req, res) => {
  try {
    const name = req.params.name;
    const doc = await mongoose.connection
      .collection("countries")
      .findOne({ name });
    if (!doc) return res.status(404).json({ error: "Country not found" });
    return res.json(doc);
  } catch (err) {
    console.error(err);
    return res.status(500).json({ error: "Internal server error" });
  }
});

/**
 * DELETE /countries/:name
 */
app.delete("/countries/:name", async (req, res) => {
  try {
    const name = req.params.name;
    const result = await mongoose.connection
      .collection("countries")
      .deleteOne({ name });
    if (result.deletedCount === 0)
      return res.status(404).json({ error: "Country not found" });
    return res.status(204).send();
  } catch (err) {
    console.error(err);
    return res.status(500).json({ error: "Internal server error" });
  }
});

/**
 * GET /status
 */
app.get("/status", async (req, res) => {
  try {
    const total = await mongoose.connection
      .collection("countries")
      .countDocuments();
    const meta = await Meta.findOne({ key: "last_refreshed_at" });
    const last_refreshed_at = meta ? meta.value : null;
    return res.json({ total_countries: total, last_refreshed_at });
  } catch (err) {
    console.error(err);
    return res.status(500).json({ error: "Internal server error" });
  }
});

/**
 * GET /countries/image
 */
app.get("/countries/image", async (req, res) => {
  try {
    if (!(await fs.pathExists(IMAGE_CACHE_PATH))) {
      return res.status(404).json({ error: "Summary image not found" });
    }
    return res.sendFile(path.resolve(IMAGE_CACHE_PATH));
  } catch (err) {
    console.error(err);
    return res.status(500).json({ error: "Internal server error" });
  }
});

/* ---------- Start ---------- */
app.listen(PORT, () => {
  console.log(`Server listening on port ${PORT}`);
});
