/**
 * Managing the Cloudflare R2 accounts that are added from the admin Storage
 * page: check the input, prove the keys work, save them encrypted, switch them
 * on and off, remove them, and recount what is stored.
 *
 * The secret access key is only ever read here (to build the S3 client) and in
 * storagePool.js. It is never returned by any API.
 */
const crypto = require("crypto");
const mongoose = require("mongoose");
const {
  ListObjectsV2Command,
  PutObjectCommand,
  DeleteObjectCommand,
} = require("@aws-sdk/client-s3");
const { encrypt } = require("./secretBox");
const {
  GIB,
  r2Endpoint,
  buildProvider,
  getProviders,
  invalidateProviders,
  StorageUsage,
  StoredFile,
  StorageProvider,
} = require("./storagePool");

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

const NAME_RE = /^[a-z0-9](?:[a-z0-9-]{0,28}[a-z0-9])$/; // 2-30 chars, no ":" (used in file ids)
const ACCOUNT_RE = /^[a-f0-9]{32}$/i;
const BUCKET_RE = /^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/;
const KEY_ID_RE = /^[A-Za-z0-9]{16,64}$/;
const SECRET_RE = /^\S{32,128}$/;

/** "AKIA1234…WXYZ": enough to recognise a key, not enough to use it. */
const keyHint = (id) => `${String(id).slice(0, 4)}…${String(id).slice(-4)}`;

/** Check the form fields. Returns clean values or throws HttpError(400). */
function validate(input = {}) {
  const text = (v) => (typeof v === "string" ? v.trim() : "");
  const name = text(input.name).toLowerCase();
  const accountId = text(input.accountId);
  const bucket = text(input.bucket);
  const accessKeyId = text(input.accessKeyId);
  const secretAccessKey = text(input.secretAccessKey);
  const quotaGB = input.quotaGB === undefined || input.quotaGB === "" ? 10 : Number(input.quotaGB);

  if (!NAME_RE.test(name)) {
    throw new HttpError(400, "Name: 2 to 30 letters, numbers or hyphens (for example r2-two).");
  }
  if (name === "r2") {
    throw new HttpError(400, 'The name "r2" is the main bucket from the server settings. Pick another name.');
  }
  if (!ACCOUNT_RE.test(accountId)) {
    throw new HttpError(400, "Account ID must be the 32-character Cloudflare account ID.");
  }
  if (!BUCKET_RE.test(bucket)) {
    throw new HttpError(400, "Bucket name: 3 to 63 lowercase letters, numbers or hyphens.");
  }
  if (!KEY_ID_RE.test(accessKeyId)) {
    throw new HttpError(400, "That does not look like an R2 Access Key ID.");
  }
  if (!SECRET_RE.test(secretAccessKey)) {
    throw new HttpError(400, "That does not look like an R2 Secret Access Key.");
  }
  if (!Number.isFinite(quotaGB) || quotaGB < 0.1 || quotaGB > 10000) {
    throw new HttpError(400, "Quota must be between 0.1 and 10000 GB.");
  }

  let publicUrl;
  try {
    const url = new URL(text(input.publicUrl));
    if (url.protocol !== "https:" || url.search || url.hash) throw new Error("bad");
    if (url.hostname.endsWith(".r2.cloudflarestorage.com")) {
      throw new HttpError(
        400,
        "That is the private S3 address. Use the bucket's public URL (r2.dev address or your own domain)."
      );
    }
    publicUrl = `${url.origin}${url.pathname}`.replace(/\/+$/, "");
  } catch (error) {
    if (error instanceof HttpError) throw error;
    throw new HttpError(400, "Public URL must be a full https:// address.");
  }

  return {
    name,
    accountId,
    bucket,
    accessKeyId,
    secretAccessKey,
    publicUrl,
    quotaBytes: Math.round(quotaGB * GIB),
  };
}

/** A short, human reason for a failed Cloudflare call. */
function explain(error) {
  const code = error?.name || error?.Code || "";
  if (code === "NoSuchBucket") return "Cloudflare says this bucket does not exist in that account.";
  if (["InvalidAccessKeyId", "SignatureDoesNotMatch", "AccessDenied", "Forbidden"].includes(code)) {
    return "Cloudflare rejected the keys. Check the Access Key ID and Secret, and that the token can read AND write this bucket.";
  }
  if (["ENOTFOUND", "ECONNREFUSED", "ETIMEDOUT"].includes(error?.code)) {
    return "Could not reach Cloudflare. Check the Account ID.";
  }
  return `Cloudflare returned an error: ${String(error?.message || code || "unknown").slice(0, 160)}`;
}

/** Write and delete one tiny object, which proves the keys can read and write. */
async function probeBucket(provider) {
  const key = `uploads/.parag-check-${crypto.randomBytes(6).toString("hex")}`;
  try {
    await provider.client.send(
      new PutObjectCommand({ Bucket: provider.bucket, Key: key, Body: "ok", ContentType: "text/plain" })
    );
    await provider.client.send(new DeleteObjectCommand({ Bucket: provider.bucket, Key: key }));
  } catch (error) {
    throw new HttpError(400, explain(error));
  }
}

/**
 * Count what is stored under uploads/ and save it as the provider's usage.
 * Stops after maxPages/maxMs. A partial count is NOT saved (it would understate
 * the usage); run scripts/syncStorageUsage.js for a very large bucket.
 * @returns {Promise<{bytes: number, files: number, partial: boolean}>}
 */
async function recount(provider, { maxPages = 60, maxMs = 8000 } = {}) {
  const started = Date.now();
  let bytes = 0;
  let files = 0;
  let pages = 0;
  let token;
  do {
    const page = await provider.client.send(
      new ListObjectsV2Command({
        Bucket: provider.bucket,
        Prefix: "uploads/",
        ContinuationToken: token,
      })
    );
    for (const object of page.Contents || []) {
      bytes += object.Size || 0;
      files += 1;
    }
    pages += 1;
    token = page.IsTruncated ? page.NextContinuationToken : undefined;
    if (token && (pages >= maxPages || Date.now() - started > maxMs)) {
      return { bytes, files, partial: true };
    }
  } while (token);

  await StorageUsage.updateOne(
    { provider: provider.name },
    { $set: { usedBytes: bytes } },
    { upsert: true }
  );
  return { bytes, files, partial: false };
}

/** Add a new R2 account. Returns the saved row without its secret. */
async function createProvider(input) {
  const v = validate(input);

  const existing = await getProviders();
  if (existing.some((p) => p.name === v.name)) {
    throw new HttpError(409, "A storage with this name already exists.");
  }
  if (existing.some((p) => p.publicUrl === v.publicUrl)) {
    throw new HttpError(409, "A storage with this public URL already exists.");
  }

  const probe = buildProvider({ ...v, endpoint: r2Endpoint(v.accountId), region: "auto" });
  await probeBucket(probe);

  const row = await StorageProvider.create({
    name: v.name,
    accountId: v.accountId,
    bucket: v.bucket,
    accessKeyId: v.accessKeyId,
    secretEnc: encrypt(v.secretAccessKey),
    publicUrl: v.publicUrl,
    quotaBytes: v.quotaBytes,
    enabled: true,
  });
  invalidateProviders();

  // The bucket may already hold files; count them. Not fatal if it fails.
  let counted = null;
  try {
    counted = await recount(probe, { maxPages: 10, maxMs: 4000 });
  } catch (error) {
    console.error(`[storage] first count of "${v.name}" failed:`, error.message);
  }
  return { id: String(row._id), name: row.name, counted };
}

function objectId(id) {
  if (!mongoose.isValidObjectId(id)) throw new HttpError(400, "Bad id.");
  return id;
}

async function setEnabled(id, enabled) {
  const row = await StorageProvider.findByIdAndUpdate(
    objectId(id),
    { $set: { enabled: Boolean(enabled) } },
    { new: true }
  )
    .lean()
    .exec();
  if (!row) throw new HttpError(404, "Storage not found.");
  invalidateProviders();
  return row;
}

/** Remove one. Refused while it still holds photos: switch it off instead. */
async function removeProvider(id) {
  const row = await StorageProvider.findById(objectId(id)).lean().exec();
  if (!row) throw new HttpError(404, "Storage not found.");
  const [files, usage] = await Promise.all([
    StoredFile.countDocuments({ provider: row.name }),
    StorageUsage.findOne({ provider: row.name }).lean().exec(),
  ]);
  if (files > 0 || (usage && usage.usedBytes > 0)) {
    throw new HttpError(
      409,
      "This storage still holds photos. Turn it off instead; removing it would break those pictures' delete links."
    );
  }
  await StorageProvider.deleteOne({ _id: row._id });
  await StorageUsage.deleteOne({ provider: row.name });
  invalidateProviders();
}

module.exports = {
  HttpError,
  keyHint,
  validate,
  recount,
  createProvider,
  setEnabled,
  removeProvider,
};
