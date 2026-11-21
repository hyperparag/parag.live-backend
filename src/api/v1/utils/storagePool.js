/**
 * A pool of free-tier storage providers, used as one big store.
 *
 * Every provider here must speak the S3 API, which covers the free tiers that
 * matter: Cloudflare R2, Backblaze B2, Supabase Storage (S3 endpoint) and
 * Firebase / Google Cloud Storage (S3-compatible "interoperability" keys).
 * GitHub, GitLab, Puter and Hugging Face are not S3 stores and are not
 * supported: GitHub in particular forbids using repositories as a file host.
 *
 * Turn it on by setting STORAGE_POOL to a JSON array, in priority order:
 *
 *   [
 *     { "name": "r2",  "endpoint": "https://<account>.r2.cloudflarestorage.com",
 *       "region": "auto", "bucket": "parag", "accessKeyId": "...",
 *       "secretAccessKey": "...", "publicUrl": "https://img.parag.live",
 *       "quotaBytes": 10737418240 },
 *     { "name": "b2",  "endpoint": "https://s3.us-west-004.backblazeb2.com",
 *       "region": "us-west-004", "bucket": "...", "accessKeyId": "...",
 *       "secretAccessKey": "...", "publicUrl": "https://f004.backblazeb2.com/file/<bucket>",
 *       "quotaBytes": 10737418240 },
 *     { "name": "supabase", "endpoint": "https://<project>.supabase.co/storage/v1/s3",
 *       "region": "<region>", "bucket": "parag", "forcePathStyle": true, "...": "..." }
 *   ]
 *
 * New files go to the first provider that still has room. When none has room,
 * the oldest ads are deleted (see fifoEviction.js) to make space.
 *
 * With STORAGE_POOL unset nothing here is used and storage.js keeps its
 * existing behaviour (single R2 bucket, ImageKit fallback).
 */
const crypto = require("crypto");
const path = require("path");
const mongoose = require("mongoose");
const {
  S3Client,
  PutObjectCommand,
  DeleteObjectCommand,
} = require("@aws-sdk/client-s3");

// Providers are treated as full a little before their real limit.
const FILL_LIMIT = 0.95;
const POOL_PREFIX = "pool:";

const usageSchema = new mongoose.Schema(
  {
    provider: { type: String, required: true, unique: true },
    usedBytes: { type: Number, default: 0 },
  },
  { timestamps: true }
);
const fileSchema = new mongoose.Schema(
  {
    fileId: { type: String, required: true, unique: true },
    provider: { type: String, required: true },
    bytes: { type: Number, default: 0 },
  },
  { timestamps: true }
);
const StorageUsage =
  mongoose.models.storageusage || mongoose.model("storageusage", usageSchema);
const StoredFile =
  mongoose.models.storedfile || mongoose.model("storedfile", fileSchema);

let cached = null;

function loadProviders() {
  if (cached) return cached;
  const raw = process.env.STORAGE_POOL;
  if (!raw) {
    cached = [];
    return cached;
  }
  let list;
  try {
    list = JSON.parse(raw);
  } catch (error) {
    throw new Error("STORAGE_POOL is not valid JSON");
  }
  cached = (Array.isArray(list) ? list : []).map((p) => {
    for (const key of ["name", "endpoint", "bucket", "accessKeyId", "secretAccessKey", "publicUrl"]) {
      if (!p[key]) throw new Error(`STORAGE_POOL entry is missing "${key}"`);
    }
    return {
      ...p,
      publicUrl: String(p.publicUrl).replace(/\/+$/, ""),
      quotaBytes: Number(p.quotaBytes) || 10 * 1024 ** 3,
      client: new S3Client({
        region: p.region || "auto",
        endpoint: p.endpoint,
        forcePathStyle: Boolean(p.forcePathStyle),
        credentials: { accessKeyId: p.accessKeyId, secretAccessKey: p.secretAccessKey },
      }),
    };
  });
  return cached;
}

const isPoolConfigured = () => loadProviders().length > 0;
const isPoolFileId = (id) => typeof id === "string" && id.startsWith(POOL_PREFIX);

function safeName(originalName = "image") {
  const ext = path.extname(originalName).toLowerCase().replace(/[^.a-z0-9]/g, "");
  const base = originalName
    .replace(path.extname(originalName), "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 60);
  return `${base || "image"}${ext}`;
}

async function usedBytes(provider) {
  const row = await StorageUsage.findOne({ provider: provider.name }).lean().exec();
  return row ? row.usedBytes : 0;
}

/** First provider with room for `size` more bytes, or null. */
async function pickProvider(size) {
  for (const provider of loadProviders()) {
    const used = await usedBytes(provider);
    if (used + size <= provider.quotaBytes * FILL_LIMIT) return provider;
  }
  return null;
}

/** Total bytes used and total quota across the pool. */
async function poolUsage() {
  let used = 0;
  let quota = 0;
  for (const provider of loadProviders()) {
    used += await usedBytes(provider);
    quota += provider.quotaBytes;
  }
  return { used, quota, ratio: quota ? used / quota : 0 };
}

/**
 * Store one image in the pool. `evict` is called (once) when every provider is
 * full; it should free at least the given number of bytes.
 * @returns {Promise<{url: string, fileId: string, size: number, name: string}>}
 */
async function uploadToPool({ buffer, fileName, mimeType, evict }) {
  const size = buffer.length;
  let provider = await pickProvider(size);

  if (!provider && evict) {
    await evict(size);
    provider = await pickProvider(size);
  }
  if (!provider) {
    const error = new Error("Storage is full");
    error.code = "STORAGE_FULL";
    throw error;
  }

  const name = safeName(fileName);
  const key = `uploads/${Date.now()}-${crypto.randomBytes(4).toString("hex")}-${name}`;
  await provider.client.send(
    new PutObjectCommand({
      Bucket: provider.bucket,
      Key: key,
      Body: buffer,
      ContentType: mimeType || "application/octet-stream",
      CacheControl: "public, max-age=31536000, immutable",
    })
  );

  const fileId = `${POOL_PREFIX}${provider.name}:${key}`;
  await StoredFile.create({ fileId, provider: provider.name, bytes: size });
  await StorageUsage.updateOne(
    { provider: provider.name },
    { $inc: { usedBytes: size } },
    { upsert: true }
  );

  return { url: `${provider.publicUrl}/${key}`, fileId, size, name };
}

/** Delete a pool file and give its bytes back. Returns true if it was removed. */
async function deleteFromPool(fileId) {
  if (!isPoolFileId(fileId)) return false;
  const [, providerName, ...rest] = fileId.split(":");
  const key = rest.join(":");
  const provider = loadProviders().find((p) => p.name === providerName);
  if (!provider || !key) return false;

  await provider.client.send(
    new DeleteObjectCommand({ Bucket: provider.bucket, Key: key })
  );
  const record = await StoredFile.findOneAndDelete({ fileId }).lean().exec();
  if (record && record.bytes) {
    await StorageUsage.updateOne(
      { provider: provider.name },
      { $inc: { usedBytes: -record.bytes } }
    );
  }
  return true;
}

/** The pool file id for one of our public URLs, or null. */
function poolFileIdFromUrl(url) {
  if (typeof url !== "string" || !isPoolConfigured()) return null;
  for (const provider of loadProviders()) {
    if (url.startsWith(provider.publicUrl + "/")) {
      try {
        const key = decodeURIComponent(
          url.slice(provider.publicUrl.length + 1).split("?")[0]
        );
        return `${POOL_PREFIX}${provider.name}:${key}`;
      } catch (error) {
        return null;
      }
    }
  }
  return null;
}

module.exports = {
  isPoolConfigured,
  isPoolFileId,
  loadProviders,
  uploadToPool,
  deleteFromPool,
  poolFileIdFromUrl,
  poolUsage,
  StorageUsage,
  StoredFile,
};
