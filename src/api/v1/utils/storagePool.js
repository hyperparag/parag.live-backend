/**
 * A pool of free-tier storage providers, used as one big store.
 *
 * Every provider speaks the S3 API: Cloudflare R2 (what this site uses),
 * Backblaze B2, Supabase Storage, Firebase / Google Cloud Storage. GitHub,
 * GitLab, Puter and Hugging Face are not S3 stores and are not supported:
 * GitHub in particular forbids using repositories as a file host.
 *
 * Where the providers come from, in this order of priority:
 *   1. STORAGE_POOL, a JSON array in the environment (source "env"):
 *        [{ "name": "r2", "endpoint": "https://<account>.r2.cloudflarestorage.com",
 *           "region": "auto", "bucket": "parag", "accessKeyId": "...",
 *           "secretAccessKey": "...", "publicUrl": "https://img.parag.live",
 *           "quotaBytes": 10737418240 }, ...]
 *   2. The existing single bucket from the R2_* variables (source "server"),
 *      named "r2". It joins the pool automatically as soon as any other
 *      provider exists, so photos already in it keep working.
 *   3. Cloudflare R2 accounts added in the admin Storage page (source "admin").
 *      Their keys are saved encrypted (see secretBox.js), and are never sent
 *      back to the browser.
 *
 * New files go to the first enabled provider that still has room. When none
 * has room, the oldest ads are deleted (see fifoEviction.js) to make space.
 *
 * With none of the above, nothing here is used and storage.js keeps its
 * original behaviour (the single R2 bucket, ImageKit fallback).
 *
 * The provider list is read from the database at most every 30 seconds per
 * server instance, so a change made in the admin page reaches every instance
 * within that time.
 */
const crypto = require("crypto");
const path = require("path");
const mongoose = require("mongoose");
const {
  S3Client,
  PutObjectCommand,
  DeleteObjectCommand,
} = require("@aws-sdk/client-s3");
const { decrypt } = require("./secretBox");

// Providers are treated as full a little before their real limit.
const FILL_LIMIT = 0.95;
const POOL_PREFIX = "pool:";
const CACHE_MS = 30 * 1000;
const GIB = 1024 ** 3;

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
// A Cloudflare R2 account added from the admin page. The secret is encrypted.
const providerSchema = new mongoose.Schema(
  {
    name: { type: String, required: true, unique: true },
    accountId: { type: String, required: true },
    bucket: { type: String, required: true },
    accessKeyId: { type: String, required: true },
    secretEnc: { type: String, required: true },
    publicUrl: { type: String, required: true },
    quotaBytes: { type: Number, default: 10 * GIB },
    enabled: { type: Boolean, default: true },
  },
  { timestamps: true }
);
const StorageUsage =
  mongoose.models.storageusage || mongoose.model("storageusage", usageSchema);
const StoredFile =
  mongoose.models.storedfile || mongoose.model("storedfile", fileSchema);
const StorageProvider =
  mongoose.models.storageprovider ||
  mongoose.model("storageprovider", providerSchema);

const r2Endpoint = (accountId) => `https://${accountId}.r2.cloudflarestorage.com`;
const trimSlash = (url) => String(url).replace(/\/+$/, "");

function buildProvider(p) {
  return {
    ...p,
    publicUrl: trimSlash(p.publicUrl),
    quotaBytes: Number(p.quotaBytes) || 10 * GIB,
    enabled: p.enabled !== false,
    client: new S3Client({
      region: p.region || "auto",
      endpoint: p.endpoint,
      forcePathStyle: Boolean(p.forcePathStyle),
      credentials: { accessKeyId: p.accessKeyId, secretAccessKey: p.secretAccessKey },
    }),
  };
}

let envCache = null;

/** Providers from STORAGE_POOL. Throws when that variable is not valid. */
function fromEnv() {
  if (envCache) return envCache;
  const raw = process.env.STORAGE_POOL;
  if (!raw) {
    envCache = [];
    return envCache;
  }
  let list;
  try {
    list = JSON.parse(raw);
  } catch (error) {
    throw new Error("STORAGE_POOL is not valid JSON");
  }
  envCache = (Array.isArray(list) ? list : []).map((p) => {
    for (const key of ["name", "endpoint", "bucket", "accessKeyId", "secretAccessKey", "publicUrl"]) {
      if (!p[key]) throw new Error(`STORAGE_POOL entry is missing "${key}"`);
    }
    return buildProvider({ ...p, source: "env", id: null });
  });
  return envCache;
}

/** The single bucket from the R2_* variables, or null. */
function fromServerR2() {
  const accountId = process.env.R2_ACCOUNT_ID;
  const accessKeyId = process.env.R2_ACCESS_KEY_ID;
  const secretAccessKey = process.env.R2_SECRET_ACCESS_KEY;
  const bucket = process.env.R2_BUCKET;
  const publicUrl = process.env.R2_PUBLIC_URL;
  if (!accountId || !accessKeyId || !secretAccessKey || !bucket || !publicUrl) return null;
  return buildProvider({
    name: "r2",
    source: "server",
    id: null,
    endpoint: r2Endpoint(accountId),
    region: "auto",
    bucket,
    accessKeyId,
    secretAccessKey,
    publicUrl,
    quotaBytes: Number(process.env.R2_QUOTA_BYTES) || 10 * GIB,
  });
}

/** Providers added in the admin page. Ones whose key cannot be read are skipped. */
async function fromDatabase() {
  const rows = await StorageProvider.find({}).sort({ createdAt: 1 }).lean().exec();
  const list = [];
  for (const row of rows) {
    let secretAccessKey;
    try {
      secretAccessKey = decrypt(row.secretEnc);
    } catch (error) {
      console.error(
        `[storage] cannot read the saved key of "${row.name}" (was STORAGE_SECRET_KEY / JWT_SECRET changed?). Enter it again in the admin Storage page.`
      );
      continue;
    }
    list.push(
      buildProvider({
        name: row.name,
        source: "admin",
        id: String(row._id),
        endpoint: r2Endpoint(row.accountId),
        region: "auto",
        bucket: row.bucket,
        accessKeyId: row.accessKeyId,
        secretAccessKey,
        publicUrl: row.publicUrl,
        quotaBytes: row.quotaBytes,
        enabled: row.enabled,
      })
    );
  }
  return list;
}

let cache = { at: 0, list: null };

/** Make the next call re-read the database (after the admin changed something). */
function invalidateProviders() {
  cache = { at: 0, list: null };
}

/**
 * Every provider, enabled or not, in upload priority order: STORAGE_POOL
 * entries, then the R2_* bucket, then admin-added ones. Empty means the pool is
 * not in use.
 */
async function getProviders() {
  if (cache.list && Date.now() - cache.at < CACHE_MS) return cache.list;

  const env = fromEnv();
  let db = [];
  let dbOk = true;
  try {
    db = await fromDatabase();
  } catch (error) {
    dbOk = false;
    console.error("[storage] could not read the admin storage providers:", error.message);
  }

  const list = [...env];
  if (env.length + db.length > 0) {
    const server = fromServerR2();
    if (server && !list.some((p) => p.publicUrl === server.publicUrl)) list.push(server);
  }
  for (const p of db) {
    if (!list.some((x) => x.name === p.name || x.publicUrl === p.publicUrl)) list.push(p);
  }

  // A failed read is not remembered, so the next upload tries again.
  if (dbOk) cache = { at: Date.now(), list };
  return list;
}

const isPoolConfigured = async () => (await getProviders()).length > 0;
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

/** First enabled provider with room for `size` more bytes, or null. */
async function pickProvider(size) {
  for (const provider of await getProviders()) {
    if (!provider.enabled) continue;
    const used = await usedBytes(provider);
    if (used + size <= provider.quotaBytes * FILL_LIMIT) return provider;
  }
  return null;
}

/** Total bytes used and total quota across the enabled providers. */
async function poolUsage() {
  let used = 0;
  let quota = 0;
  for (const provider of await getProviders()) {
    if (!provider.enabled) continue;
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
  const provider = (await getProviders()).find((p) => p.name === providerName);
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
async function poolFileIdFromUrl(url) {
  if (typeof url !== "string") return null;
  for (const provider of await getProviders()) {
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
  GIB,
  r2Endpoint,
  buildProvider,
  getProviders,
  invalidateProviders,
  isPoolConfigured,
  isPoolFileId,
  uploadToPool,
  deleteFromPool,
  poolFileIdFromUrl,
  poolUsage,
  StorageUsage,
  StoredFile,
  StorageProvider,
};
