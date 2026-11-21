/**
 * Checks every uploaded image before it is stored.
 *
 * 1. File type: the real bytes must be a JPEG, PNG, WebP or GIF. The type the
 *    browser claims is not trusted.
 * 2. Adult content: sent to Sightengine's nudity model (free plan: 2,000
 *    checks a month). Set SIGHTENGINE_USER and SIGHTENGINE_SECRET to turn it on.
 *    Without them adult images are NOT detected; a warning is logged. Set
 *    IMAGE_MODERATION_REQUIRED=true to refuse all uploads until it is set up.
 */
const ALLOWED = {
  "image/jpeg": (b) => b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff,
  "image/png": (b) =>
    b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47,
  "image/gif": (b) => b.slice(0, 3).toString("ascii") === "GIF",
  "image/webp": (b) =>
    b.slice(0, 4).toString("ascii") === "RIFF" &&
    b.slice(8, 12).toString("ascii") === "WEBP",
};

/** The real image type from the file's first bytes, or null. */
function sniffImageType(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 12) return null;
  return Object.keys(ALLOWED).find((type) => ALLOWED[type](buffer)) || null;
}

let warned = false;

/**
 * @returns {Promise<{ok: boolean, reason?: string}>}
 */
async function checkImage({ buffer }) {
  if (!sniffImageType(buffer)) {
    return { ok: false, reason: "Only JPEG, PNG, WebP or GIF images are allowed." };
  }

  const user = process.env.SIGHTENGINE_USER;
  const secret = process.env.SIGHTENGINE_SECRET;
  if (!user || !secret) {
    if (String(process.env.IMAGE_MODERATION_REQUIRED).toLowerCase() === "true") {
      return { ok: false, reason: "Image checking is not available right now." };
    }
    if (!warned) {
      console.warn("[moderation] SIGHTENGINE_USER/SECRET not set: adult images are not being detected");
      warned = true;
    }
    return { ok: true };
  }

  try {
    const form = new FormData();
    form.append("media", new Blob([buffer], { type: sniffImageType(buffer) }), "upload");
    form.append("models", "nudity-2.0");
    form.append("api_user", user);
    form.append("api_secret", secret);
    const response = await fetch("https://api.sightengine.com/1.0/check.json", {
      method: "POST",
      body: form,
    });
    const body = await response.json();
    if (body.status !== "success" || !body.nudity) {
      throw new Error(`unexpected response (${response.status})`);
    }
    const n = body.nudity;
    const adult =
      (n.sexual_activity || 0) > 0.5 ||
      (n.sexual_display || 0) > 0.5 ||
      (n.erotica || 0) > 0.6;
    if (adult) {
      return { ok: false, reason: "This image is not allowed on Parag." };
    }
    return { ok: true };
  } catch (error) {
    console.error("[moderation] image check failed:", error.message);
    // The checker being down should not silently let adult images through when
    // moderation is required; otherwise keep the site working.
    if (String(process.env.IMAGE_MODERATION_REQUIRED).toLowerCase() === "true") {
      return { ok: false, reason: "Image checking is not available right now." };
    }
    return { ok: true };
  }
}

module.exports = { checkImage, sniffImageType };
