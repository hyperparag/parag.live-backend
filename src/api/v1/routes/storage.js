const express = require("express");
const verifyAdmin = require("../middleware/adminCheck");
const storage = require("../utils/storage");
const pool = require("../utils/storagePool");
const providers = require("../utils/storageProviders");

const router = express.Router();

const GIB = 1024 ** 3;

const requireSuperAdmin = (req, res, next) =>
  req.decoded?.role === "superAdmin"
    ? next()
    : res.status(403).send({ message: "Only the super admin can change storage." });

/** Run a handler; known problems (bad input, not found) answer with their own message. */
const handle = (fn) => async (req, res) => {
  try {
    await fn(req, res);
  } catch (error) {
    if (error instanceof providers.HttpError) {
      return res.status(error.status).send({ message: error.message });
    }
    console.error("[storage] request failed:", error);
    res.status(500).send({ message: "Something went wrong with the storage request." });
  }
};

const hostOf = (url) => {
  try {
    return new URL(url).host;
  } catch (error) {
    return "";
  }
};

/**
 * Admin only: how full the image storage is, for the admin "Storage" page.
 *
 * Three cases, depending on what is configured (see utils/storagePool.js):
 *  - "pool":      the pool is in use (STORAGE_POOL, and/or R2 accounts added in
 *                 the admin page). Usage comes from the database counters that
 *                 every upload and delete keeps up to date.
 *  - "r2":        only the single bucket from the R2_* variables (plus the
 *                 private ID-photo bucket, if any). R2 cannot report usage over
 *                 the S3 API, so the buckets are listed; a very large bucket is
 *                 measured only in part (`partial: true`). The free plan is
 *                 10 GB per Cloudflare account, shared by all its buckets; set
 *                 R2_QUOTA_BYTES if yours differs.
 *  - "imagekit":  nothing to measure here.
 *
 * Every row is { name, used, files, partial, quota? } with sizes in bytes. Pool
 * rows also say where they came from (source), whether they are on, and show
 * only a hint of the access key, never the secret.
 */
router.get("/", verifyAdmin, handle(async (req, res) => {
  const canManage = req.decoded?.role === "superAdmin";
  const list = await pool.getProviders();

  if (list.length > 0) {
    const dbRows = await pool.StorageProvider.find({}).lean().exec();
    const byName = new Map(dbRows.map((r) => [r.name, r]));

    const rows = [];
    for (const provider of list) {
      const [usage, files] = await Promise.all([
        pool.StorageUsage.findOne({ provider: provider.name }).lean().exec(),
        pool.StoredFile.countDocuments({ provider: provider.name }),
      ]);
      const row = byName.get(provider.name);
      rows.push({
        id: provider.id,
        name: provider.name,
        source: provider.source, // "env" | "server" | "admin"
        enabled: provider.enabled,
        used: usage?.usedBytes || 0,
        counted: Boolean(usage),
        quota: provider.quotaBytes,
        files,
        partial: false,
        bucket: provider.bucket,
        publicHost: hostOf(provider.publicUrl),
        keyHint: row ? providers.keyHint(row.accessKeyId) : undefined,
      });
    }
    // Saved providers whose key can no longer be read (the encryption key changed).
    for (const row of dbRows) {
      if (!list.some((p) => p.name === row.name)) {
        rows.push({
          id: String(row._id),
          name: row.name,
          source: "admin",
          enabled: row.enabled,
          broken: true,
          used: 0,
          counted: false,
          quota: row.quotaBytes,
          files: 0,
          partial: false,
          bucket: row.bucket,
          publicHost: hostOf(row.publicUrl),
          keyHint: providers.keyHint(row.accessKeyId),
        });
      }
    }
    const live = rows.filter((r) => r.enabled && !r.broken);
    return res.send({
      mode: "pool",
      autoDelete: true,
      canManage,
      rows,
      used: live.reduce((sum, r) => sum + r.used, 0),
      quota: live.reduce((sum, r) => sum + r.quota, 0),
    });
  }

  if (storage.isR2Configured()) {
    const buckets = [
      { name: "Photos (public bucket)", bucket: process.env.R2_BUCKET },
    ];
    if (storage.isPrivateConfigured()) {
      buckets.push({
        name: "ID photos (private bucket)",
        bucket: process.env.R2_PRIVATE_BUCKET,
      });
    }
    const rows = await Promise.all(
      buckets.map(async ({ name, bucket }) => {
        const { bytes, files, partial } = await storage.measureR2Bucket(bucket);
        return { name, used: bytes, files, partial };
      })
    );
    return res.send({
      mode: "r2",
      autoDelete: false,
      canManage,
      rows,
      used: rows.reduce((sum, r) => sum + r.used, 0),
      quota: Number(process.env.R2_QUOTA_BYTES) || 10 * GIB,
    });
  }

  return res.send({ mode: "imagekit", autoDelete: false, canManage, rows: [], used: 0, quota: 0 });
}));

// Add a Cloudflare R2 account. The keys are checked against Cloudflare first,
// then saved encrypted.
router.post("/providers", verifyAdmin, requireSuperAdmin, handle(async (req, res) => {
  const created = await providers.createProvider(req.body);
  res.status(201).send(created);
}));

// Switch one on or off. A switched-off storage gets no new photos but its
// existing pictures keep working.
router.patch("/providers/:id", verifyAdmin, requireSuperAdmin, handle(async (req, res) => {
  await providers.setEnabled(req.params.id, req.body?.enabled);
  res.send({ message: "ok" });
}));

router.delete("/providers/:id", verifyAdmin, requireSuperAdmin, handle(async (req, res) => {
  await providers.removeProvider(req.params.id);
  res.send({ message: "ok" });
}));

// Count the photos really stored in one provider and save the total.
router.post("/recount/:name", verifyAdmin, requireSuperAdmin, handle(async (req, res) => {
  const provider = (await pool.getProviders()).find((p) => p.name === req.params.name);
  if (!provider) return res.status(404).send({ message: "Storage not found." });
  res.send(await providers.recount(provider));
}));

module.exports = router;
