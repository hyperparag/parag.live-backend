/**
 * Encrypts small secrets (storage access keys) before they are saved in the
 * database, so a copy of the database alone does not give away the keys.
 *
 * AES-256-GCM. The key is derived from STORAGE_SECRET_KEY, or from JWT_SECRET
 * when that is not set. If that value ever changes, saved keys can no longer
 * be read and must be entered again in the admin Storage page; set a separate
 * STORAGE_SECRET_KEY so rotating JWT_SECRET (to log everyone out) is safe.
 *
 * Stored as "v1:<iv>:<tag>:<data>", each part base64.
 */
const crypto = require("crypto");

function secretKey() {
  const secret = process.env.STORAGE_SECRET_KEY || process.env.JWT_SECRET;
  if (!secret) {
    throw new Error(
      "Set STORAGE_SECRET_KEY (or JWT_SECRET) so storage keys can be saved safely."
    );
  }
  return crypto.createHash("sha256").update(String(secret)).digest();
}

function encrypt(plain) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", secretKey(), iv);
  const data = Buffer.concat([cipher.update(String(plain), "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return ["v1", iv, tag, data].map((part, i) => (i === 0 ? part : part.toString("base64"))).join(":");
}

/** Throws when the value was not made with the current key. */
function decrypt(box) {
  const [version, iv, tag, data] = String(box || "").split(":");
  if (version !== "v1" || !iv || !tag || !data) throw new Error("unreadable secret");
  const decipher = crypto.createDecipheriv(
    "aes-256-gcm",
    secretKey(),
    Buffer.from(iv, "base64")
  );
  decipher.setAuthTag(Buffer.from(tag, "base64"));
  return Buffer.concat([
    decipher.update(Buffer.from(data, "base64")),
    decipher.final(),
  ]).toString("utf8");
}

module.exports = { encrypt, decrypt };
