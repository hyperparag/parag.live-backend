/**
 * One-off clean-up: remove the old Adult and Dating ads (and their photos).
 *
 *   node scripts/removeAdultDatingData.js --before=2026-11-06T00:00:00Z
 *       DRY RUN. Prints what would be deleted. Changes nothing.
 *
 *   node scripts/removeAdultDatingData.js --before=2026-11-06T00:00:00Z --backup-dir=./backup --execute
 *       Writes every matching ad to a backup file first, then deletes the ads
 *       and their stored photos.
 *
 * --before is required. Only ads created before that moment are touched, so
 * that Dating ads posted under the new rules are never removed by a re-run.
 * Use the moment the new version goes live.
 *
 * Also removes side banner ads in the old adult/dating categories. Blogs, users
 * and everything else are left alone; the dry run reports the blog count.
 */
require("dotenv").config();
const fs = require("fs");
const path = require("path");
const mongoose = require("mongoose");
const { dbConnection } = require("../src/api/v1/config");
const { Product, Ads, Blogs } = require("../src/api/v1/models");
const { deleteProductImages } = require("../src/api/v1/utils/productImages");

const LEGACY_TOP = ["Adult", "Dating"];
const LEGACY_SUB = [
  // Dating
  "Women-Men", "Men-Men", "Men-Women", "Women-Women", "Hookup Tonight",
  // Adult
  "Adult Jobs", "Bodyrubs", "Dom-Fetish", "Female Escorts", "Male Escorts",
  "Strip Clubs", "Phone and Websites", "Sugar Babies",
];

const args = Object.fromEntries(
  process.argv.slice(2).map((a) => {
    const [k, v] = a.replace(/^--/, "").split("=");
    return [k, v === undefined ? true : v];
  }),
);

async function main() {
  const before = new Date(args.before);
  if (!args.before || Number.isNaN(before.getTime())) {
    throw new Error("Pass --before=<ISO date>, e.g. --before=2026-11-06T00:00:00Z");
  }
  const execute = args.execute === true;
  if (execute && !args["backup-dir"]) {
    throw new Error("--execute needs --backup-dir=<folder> so a backup is written first");
  }

  await dbConnection();
  // dbConnection() logs a failure instead of throwing, so check the state.
  if (mongoose.connection.readyState !== 1) {
    throw new Error("Could not connect to the database");
  }

  const productFilter = {
    createdAt: { $lt: before },
    $or: [{ category: { $in: LEGACY_TOP } }, { subCategory: { $in: LEGACY_SUB } }],
  };
  const adsFilter = {
    createdAt: { $lt: before },
    category: { $in: [...LEGACY_TOP, ...LEGACY_SUB] },
  };

  const total = await Product.countDocuments({});
  const matching = await Product.countDocuments(productFilter);
  const byCategory = await Product.aggregate([
    { $match: productFilter },
    { $group: { _id: { c: "$category", s: "$subCategory" }, n: { $sum: 1 } } },
    { $sort: { n: -1 } },
  ]);
  const sideAds = await Ads.countDocuments(adsFilter);
  const blogs = await Blogs.countDocuments({});

  console.log(`Ads in database:            ${total}`);
  console.log(`Old Adult/Dating ads:       ${matching}  (created before ${before.toISOString()})`);
  console.log(`Ads that stay:              ${total - matching}`);
  console.log(`Old adult/dating banners:   ${sideAds}`);
  console.log(`Blogs (NOT touched):        ${blogs}`);
  console.log("By category / sub-category:");
  for (const row of byCategory) {
    console.log(`  ${String(row._id.c)} / ${String(row._id.s)}: ${row.n}`);
  }

  if (!execute) {
    console.log("\nDRY RUN: nothing was changed. Add --execute --backup-dir=<folder> to delete.");
    return;
  }

  // 1. Backup first. If this fails, nothing is deleted.
  const dir = path.resolve(args["backup-dir"]);
  fs.mkdirSync(dir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const productFile = path.join(dir, `products-${stamp}.ndjson`);
  const adsFile = path.join(dir, `sideads-${stamp}.ndjson`);
  let backedUp = 0;
  const pOut = fs.createWriteStream(productFile);
  for await (const doc of Product.find(productFilter).lean().cursor()) {
    pOut.write(JSON.stringify(doc) + "\n");
    backedUp += 1;
  }
  await new Promise((resolve) => pOut.end(resolve));
  const aOut = fs.createWriteStream(adsFile);
  for await (const doc of Ads.find(adsFilter).lean().cursor()) {
    aOut.write(JSON.stringify(doc) + "\n");
  }
  await new Promise((resolve) => aOut.end(resolve));
  if (backedUp !== matching) {
    throw new Error(`Backup wrote ${backedUp} ads but ${matching} matched. Stopping; nothing deleted.`);
  }
  console.log(`\nBackup written: ${productFile}`);
  console.log(`Backup written: ${adsFile}`);

  // 2. Delete photos and rows, in small batches. Each batch is a fresh query
  // (deleted ads drop out of the filter), so a long run cannot lose a cursor.
  let deletedAds = 0;
  let deletedFiles = 0;
  for (;;) {
    const batch = await Product.find(productFilter).limit(100).lean().exec();
    if (batch.length === 0) break;
    for (const doc of batch) {
      deletedFiles += await deleteProductImages(doc);
    }
    const res = await Product.deleteMany({ _id: { $in: batch.map((d) => d._id) } });
    deletedAds += res.deletedCount;
    console.log(`  deleted ${deletedAds} ads so far...`);
  }
  const bannerResult = await Ads.deleteMany(adsFilter);

  console.log(`\nDone. Deleted ${deletedAds} ads, ${deletedFiles} stored photos, ${bannerResult.deletedCount} banners.`);
}

main()
  .catch((error) => {
    console.error("FAILED:", error.message);
    process.exitCode = 1;
  })
  .finally(async () => {
    await mongoose.disconnect().catch(() => {});
  });
