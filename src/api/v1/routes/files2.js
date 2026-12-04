const router = require("express").Router();
const multer = require("multer");

const { uploadImage } = require("../utils/storage");
const verifyToken = require("../middleware/checkLogin");
const { checkImage, sniffImageType } = require("../utils/imageModeration");
const { isPrivateConfigured, uploadPrivate } = require("../utils/storage");

const storage = multer.memoryStorage();
// Photos are compressed to ~50KB by the browser before upload, but GIFs are
// sent as they are (compressing one drops its animation), so ad banners need
// room. Note that Vercel refuses any request body over 4.5MB before it gets
// here, so on Vercel the real ceiling is a little under 4.5MB.
const MAX_FILE_MB = 5;
const upload = multer({
  storage: storage,
  limits: { fileSize: MAX_FILE_MB * 1024 * 1024, files: 5 },
});

// multer reports a too-large file to Express's error handler, which answered
// with a bare 500, so the route's own "too large" message was never sent.
const acceptImages = (max) => (req, res, next) =>
  upload.array("images", max)(req, res, (error) => {
    if (error && error.code === "LIMIT_FILE_SIZE") {
      return res
        .status(413)
        .json({ error: `Image is too large. Maximum size is ${MAX_FILE_MB}MB.` });
    }
    next(error);
  });

// Signed-in users only: uploads use the free storage quota, so anonymous
// uploads would let anyone fill it.
router.post("/files", verifyToken, acceptImages(5), async (req, res) => {
  try {
    const files = req.files || [];

    const uploadedFiles = [];

    // Check every image first, so one bad image means nothing is stored.
    for (const file of files) {
      const verdict = await checkImage({ buffer: file.buffer });
      if (!verdict.ok) {
        return res.status(422).json({ error: verdict.reason });
      }
    }

    for (const file of files) {
      // fileId is what delete needs later (an R2 object key, or an ImageKit id).
      uploadedFiles.push(
        await uploadImage({
          buffer: file.buffer,
          fileName: file.originalname,
          mimeType: file.mimetype,
        })
      );
    }

    res.json({
      urls: uploadedFiles.map((f) => f.url),
      files: uploadedFiles,
    });
  } catch (error) {
    console.error("Error uploading files:", error);
    if (error.code === "STORAGE_FULL") {
      return res
        .status(507)
        .json({ error: "Storage is full right now. Please try again later." });
    }
    res.status(500).json({ error: "An error occurred while uploading files." });
  }
});

// ID documents. They go to a private bucket and are never given a public URL;
// only an admin can open them, through a short-lived signed link. The adult
// image scan is skipped here on purpose (these are ID photos), but the file
// type is still checked. If no private bucket is configured they fall back to
// the normal public storage, and a warning is logged.
router.post("/private", verifyToken, acceptImages(2), async (req, res) => {
  try {
    const files = req.files || [];
    for (const file of files) {
      if (!sniffImageType(file.buffer)) {
        return res
          .status(422)
          .json({ error: "Only JPEG, PNG, WebP or GIF images are allowed." });
      }
    }
    const uploaded = [];
    for (const file of files) {
      const args = {
        buffer: file.buffer,
        fileName: file.originalname,
        mimeType: file.mimetype,
      };
      if (isPrivateConfigured()) {
        uploaded.push(await uploadPrivate(args));
      } else {
        console.warn("[storage] R2_PRIVATE_BUCKET is not set: ID photos are going to PUBLIC storage");
        uploaded.push(await uploadImage(args));
      }
    }
    res.json({ urls: uploaded.map((f) => f.url), files: uploaded });
  } catch (error) {
    console.error("Error uploading private files:", error);
    res.status(500).json({ error: "An error occurred while uploading files." });
  }
});

module.exports = router;
