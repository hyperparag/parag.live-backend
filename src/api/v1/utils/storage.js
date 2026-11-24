/**
 * Image storage.
 *
 * New uploads go to Cloudflare R2 when it is configured (R2_* variables), and
 * fall back to ImageKit otherwise, so the switch can be made by setting
 * environment variables with no code change.
 *
 * R2 speaks the S3 API, so this uses the AWS SDK that is already a dependency.
 *
 * Every upload returns { url, fileId, size, name }. For R2 the fileId is the
 * object key; ImageKit ids never start with the R2 key prefix, which is how
 * deletion tells the two apart for images uploaded before the switch.
 */
const crypto = require("crypto");
const path = require("path");
const {
  S3Client,
  PutObjectCommand,
  DeleteObjectCommand,
  GetObjectCommand,
  ListObjectsV2Command,
} = require("@aws-sdk/client-s3");

const KEY_PREFIX = "uploads/";

let r2 = null;

function r2Config() {
  const accountId = process.env.R2_ACCOUNT_ID;
  const accessKeyId = process.env.R2_ACCESS_KEY_ID;
  const secretAccessKey = process.env.R2_SECRET_ACCESS_KEY;
  const bucket = process.env.R2_BUCKET;
  const publicUrl = (process.env.R2_PUBLIC_URL || "").replace(/\/+$/, "");
  if (!accountId || !accessKeyId || !secretAccessKey || !bucket || !publicUrl) {
    return null;
  }
  return { accountId, accessKeyId, secretAccessKey, bucket, publicUrl };
}

function isR2Configured() {
  return Boolean(r2Config());
}

function getR2() {
  const cfg = r2Config();
  if (!cfg) throw new Error("R2 is not configured.");
  if (!r2) {
    r2 = new S3Client({
      region: "auto",
      endpoint: `https://${cfg.accountId}.r2.cloudflarestorage.com`,
      credentials: {
        accessKeyId: cfg.accessKeyId,
        secretAccessKey: cfg.secretAccessKey,
      },
    });
  }
  return { client: r2, cfg };
}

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

/**
 * Store one image. `buffer` is the file content.
 * @returns {Promise<{url: string, fileId: string, size: number, name: string}>}
 */
async function uploadImage({ buffer, fileName, mimeType }) {
  // The free storage pool, when STORAGE_POOL is set. When every provider is
  // full, the oldest ads are deleted to make room (FIFO).
  const pool = require("./storagePool");
  if (await pool.isPoolConfigured()) {
    const { evictOldest } = require("./fifoEviction");
    return pool.uploadToPool({
      buffer,
      fileName,
      mimeType,
      evict: (bytesNeeded) => evictOldest(bytesNeeded),
    });
  }

  if (isR2Configured()) {
    const { client, cfg } = getR2();
    const name = safeName(fileName);
    const key = `${KEY_PREFIX}${Date.now()}-${crypto.randomBytes(4).toString("hex")}-${name}`;

    await client.send(
      new PutObjectCommand({
        Bucket: cfg.bucket,
        Key: key,
        Body: buffer,
        ContentType: mimeType || "application/octet-stream",
        // Keys are unique, so a stored image never changes.
        CacheControl: "public, max-age=31536000, immutable",
      })
    );

    return { url: `${cfg.publicUrl}/${key}`, fileId: key, size: buffer.length, name };
  }

  // Fallback: ImageKit (kept until R2 is configured).
  const { getImagekit } = require("./imagekit");
  const response = await getImagekit().upload({
    file: buffer,
    fileName: `${safeName(fileName).replace(/\.[^.]+$/, "")}-${Date.now()}`,
    mimeType,
  });
  return {
    url: response.url,
    fileId: response.fileId,
    size: response.size,
    name: response.name,
  };
}

/**
 * Private files (ID photos).
 *
 * Set R2_PRIVATE_BUCKET to the name of a second R2 bucket that has NO public
 * access (no r2.dev URL, no custom domain). Files are stored there under an id
 * like "private:private/<name>" and can only be read through a short-lived
 * signed link that an admin asks for. Uses the same R2 credentials.
 */
const PRIVATE_PREFIX = "private:";

function isPrivateConfigured() {
  return Boolean(process.env.R2_PRIVATE_BUCKET && isR2Configured());
}

const isPrivateId = (id) => typeof id === "string" && id.startsWith(PRIVATE_PREFIX);

async function uploadPrivate({ buffer, fileName, mimeType }) {
  const { client } = getR2();
  const name = safeName(fileName);
  const key = `private/${Date.now()}-${crypto.randomBytes(8).toString("hex")}-${name}`;
  await client.send(
    new PutObjectCommand({
      Bucket: process.env.R2_PRIVATE_BUCKET,
      Key: key,
      Body: buffer,
      ContentType: mimeType || "application/octet-stream",
      CacheControl: "private, no-store",
    })
  );
  const fileId = `${PRIVATE_PREFIX}${key}`;
  // There is no public URL; the id doubles as the stored reference.
  return { url: fileId, fileId, size: buffer.length, name };
}

/** A link to read one private file, valid for `seconds` seconds. */
async function signedPrivateUrl(fileId, seconds = 600) {
  const { getSignedUrl } = require("@aws-sdk/s3-request-presigner");
  const { client } = getR2();
  return getSignedUrl(
    client,
    new GetObjectCommand({
      Bucket: process.env.R2_PRIVATE_BUCKET,
      Key: fileId.slice(PRIVATE_PREFIX.length),
    }),
    { expiresIn: seconds }
  );
}

async function deletePrivate(fileId) {
  const { client } = getR2();
  await client.send(
    new DeleteObjectCommand({
      Bucket: process.env.R2_PRIVATE_BUCKET,
      Key: fileId.slice(PRIVATE_PREFIX.length),
    })
  );
}

const isR2Key = (id) => typeof id === "string" && id.startsWith(KEY_PREFIX);

/** True when this URL is an image we stored in R2. */
function isR2Url(url) {
  const cfg = r2Config();
  return Boolean(cfg && typeof url === "string" && url.startsWith(cfg.publicUrl + "/"));
}

/** The R2 object key for one of our R2 URLs, or null. */
function r2KeyFromUrl(url) {
  const cfg = r2Config();
  if (!cfg || !isR2Url(url)) return null;
  try {
    return decodeURIComponent(url.slice(cfg.publicUrl.length + 1).split("?")[0]);
  } catch (error) {
    return null;
  }
}

/** Delete an R2 object by key. Deleting a missing key succeeds in S3/R2. */
async function deleteR2Object(key) {
  const { client, cfg } = getR2();
  await client.send(new DeleteObjectCommand({ Bucket: cfg.bucket, Key: key }));
}

/**
 * How much is stored in an R2 bucket, found by listing it (R2 has no usage
 * call over the S3 API). Stops after `maxPages` pages (1,000 files each) or
 * `maxMs` and reports `partial: true`, so a huge bucket cannot time out the
 * admin page. Only used by the admin storage page.
 * @returns {Promise<{bytes: number, files: number, partial: boolean}>}
 */
async function measureR2Bucket(bucket, prefix = "", { maxPages = 30, maxMs = 6000 } = {}) {
  const { client } = getR2();
  const started = Date.now();
  let bytes = 0;
  let files = 0;
  let pages = 0;
  let token;
  do {
    const page = await client.send(
      new ListObjectsV2Command({ Bucket: bucket, Prefix: prefix, ContinuationToken: token })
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
  return { bytes, files, partial: false };
}

module.exports = {
  measureR2Bucket,
  isPrivateConfigured,
  isPrivateId,
  uploadPrivate,
  signedPrivateUrl,
  deletePrivate,
  KEY_PREFIX,
  isR2Configured,
  isR2Key,
  isR2Url,
  r2KeyFromUrl,
  uploadImage,
  deleteR2Object,
};
