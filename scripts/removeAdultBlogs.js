/**
 * One-off clean-up: remove the old blogs that carry adult / escort wording, and
 * move the remaining blogs to the Dating category.
 *
 *   node scripts/removeAdultBlogs.js
 *       DRY RUN. Prints what would be deleted and what stays. Changes nothing.
 *
 *   node scripts/removeAdultBlogs.js --execute --backup-dir=<folder>
 *       Writes every blog to a backup file first (the ones to delete AND the
 *       ones to keep, as they are now), then deletes the flagged blogs with
 *       their cover image, and sets category + subCategory of the rest to
 *       "Dating".
 *
 * A blog is flagged when its title, link, meta text or body contains one of the
 * ADULT words below. The category is NOT looked at: every old blog sits in one of
 * the old gender categories (Men-Men...), whatever it says. The names of the old
 * adult classified sites (MegaPersonals, Backpage, SkipTheGames) count as adult
 * wording too: those blogs only exist to attract that audience.
 *
 * Review the dry run before executing: it lists every blog that stays, and every
 * flagged blog that matched ONLY in the body.
 *
 *   node scripts/removeAdultBlogs.js --backup-only --backup-dir=<folder>
 *       Writes the backup files and stops. Deletes and changes nothing.
 */
require("dotenv").config();
const fs = require("fs");
const path = require("path");
const mongoose = require("mongoose");
const { dbConnection } = require("../src/api/v1/config");
const { Blogs } = require("../src/api/v1/models");
const { resolveFileId, deleteOne } = require("../src/api/v1/utils/imagekitStore");

const ADULT =
  /\b(escorts?|call\s*girls?|erotic|body\s*rubs?|bodyrubs?|happy\s*ending|hook\s*ups?|sex|sexy|sexual|nude|nudes|naked|porn|xxx|fetish|dominatrix|strip\s*clubs?|sugar\s*(?:baby|babies|daddy|daddies)|incall|outcall|brothels?|adult\s+(?:services?|entertainment|massage|dating)|companion\s+services?|tryst|massage\s+parlou?rs?|shemale|tgirls?|live\s+cam|cam\s+girls?|adult\s+classifieds?|casual\s+encounters?|mega\s*personals?|backpage|skip\s*the\s*games)\b/i;

const args = Object.fromEntries(
  process.argv.slice(2).map((a) => {
    const [k, v] = a.replace(/^--/, "").split("=");
    return [k, v === undefined ? true : v];
  }),
);

const stripHtml = (html) => String(html || "").replace(/<[^>]*>/g, " ");

// Which fields of a blog contain adult wording.
function matchedFields(blog) {
  const fields = {
    title: blog.title,
    permalink: blog.permalink,
    metaKey: blog.metaKey,
    metaDesc: blog.metaDesc,
    body: stripHtml(blog.desc),
  };
  return Object.entries(fields)
    .filter(([, text]) => ADULT.test(String(text || "")))
    .map(([name]) => name);
}

async function main() {
  const execute = args.execute === true;
  const backupOnly = args["backup-only"] === true;
  if ((execute || backupOnly) && !args["backup-dir"]) {
    throw new Error("--execute and --backup-only need --backup-dir=<folder>");
  }

  await dbConnection();
  // dbConnection() logs a failure instead of throwing, so check the state.
  if (mongoose.connection.readyState !== 1) {
    throw new Error("Could not connect to the database");
  }

  const blogs = await Blogs.find({}).lean().exec();
  const flagged = [];
  const kept = [];
  for (const blog of blogs) {
    const fields = matchedFields(blog);
    (fields.length ? flagged : kept).push({ blog, fields });
  }
  const bodyOnly = flagged.filter((f) => f.fields.length === 1 && f.fields[0] === "body");

  console.log(`Blogs in database:                 ${blogs.length}`);
  console.log(`Flagged (adult wording) = DELETE:  ${flagged.length}`);
  console.log(`Not flagged = KEEP, move to Dating: ${kept.length}`);
  console.log(`  of the flagged, match only in the body text: ${bodyOnly.length}`);

  const imageHosts = {};
  for (const { blog } of flagged) {
    const host = (() => {
      try {
        return new URL(blog.image).host;
      } catch {
        return blog.image ? "(not a url)" : "(no image)";
      }
    })();
    imageHosts[host] = (imageHosts[host] || 0) + 1;
  }
  console.log("Cover images of the blogs to delete, by host:", imageHosts);

  console.log("\nBlogs that STAY:");
  for (const { blog } of kept) {
    console.log(`  - ${blog._id}  [${blog.category}/${blog.subCategory}]  ${blog.title}`);
  }
  console.log("\nFlagged ONLY by body text (check these by eye):");
  for (const { blog } of bodyOnly) {
    console.log(`  - ${blog._id}  ${blog.title}`);
  }
  console.log("\nSample of blogs to DELETE:");
  for (const { blog, fields } of flagged.slice(0, 8)) {
    console.log(`  - ${blog.title}  (matched: ${fields.join(", ")})`);
  }

  if (!execute && !backupOnly) {
    console.log("\nDRY RUN: nothing was changed. Add --execute --backup-dir=<folder> to apply.");
    return;
  }

  // 1. Backup first. If this fails, nothing is changed.
  const dir = path.resolve(args["backup-dir"]);
  fs.mkdirSync(dir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const deleteFile = path.join(dir, `blogs-deleted-${stamp}.ndjson`);
  const keepFile = path.join(dir, `blogs-kept-before-${stamp}.ndjson`);
  fs.writeFileSync(deleteFile, flagged.map((f) => JSON.stringify(f.blog)).join("\n") + "\n");
  fs.writeFileSync(keepFile, kept.map((f) => JSON.stringify(f.blog)).join("\n") + "\n");
  const written = fs.readFileSync(deleteFile, "utf8").split("\n").filter(Boolean).length;
  if (written !== flagged.length) {
    throw new Error(`Backup wrote ${written} blogs but ${flagged.length} are flagged. Stopping; nothing changed.`);
  }
  console.log(`\nBackup written: ${deleteFile}`);
  console.log(`Backup written: ${keepFile}`);
  if (!execute) {
    console.log("\n--backup-only: nothing was deleted or changed.");
    return;
  }

  // 2. Delete cover images, then the rows.
  let removedImages = 0;
  for (const { blog } of flagged) {
    if (!blog.image) continue;
    const id = await resolveFileId(blog.image);
    if (id && (await deleteOne(id))) removedImages += 1;
  }
  const deleted = await Blogs.deleteMany({ _id: { $in: flagged.map((f) => f.blog._id) } });

  // 3. The rest go to Dating.
  const moved = await Blogs.updateMany(
    { _id: { $in: kept.map((f) => f.blog._id) } },
    { $set: { category: "Dating", subCategory: "Dating" } },
  );

  console.log(
    `\nDone. Deleted ${deleted.deletedCount} blogs and ${removedImages} cover images. Moved ${moved.modifiedCount} blogs to Dating.`,
  );
}

main()
  .catch((error) => {
    console.error("FAILED:", error.message);
    process.exitCode = 1;
  })
  .finally(async () => {
    await mongoose.disconnect().catch(() => {});
  });
