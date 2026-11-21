const router = require("express").Router();

const verifyAdmin = require("../middleware/adminCheck");
const verifyToken = require("../middleware/checkLogin");

// Both of these used to be open to anyone. A user may submit and read only
// their own verification; admins may read anyone's.
const ownerOnly = (req, res, next) => {
  const d = req.decoded || {};
  req.body = { ...(req.body || {}), userId: d._id };
  next();
};
const selfOrAdmin = (req, res, next) => {
  const d = req.decoded || {};
  if (d.role === "admin" || d.role === "superAdmin") return next();
  if (String(d._id) === String(req.params.userId)) return next();
  return res.status(403).json({ message: "Forbidden" });
};
const {
  addVerification,
  getVerifications,
  getUserVerification,
  updateVerification,
  deleteVerification,
  deleteManyVerifications,
} = require("../verification/controllers");

router.post("/", verifyToken, ownerOnly, addVerification);
router.get("/user/:userId", verifyToken, selfOrAdmin, getUserVerification);
router.get("/", verifyAdmin, getVerifications);

// Admin: short-lived links to open the submitted ID photos. Photos stored
// before the private bucket existed already have a normal URL and are passed
// through unchanged.
router.get("/:id/signed", verifyAdmin, async (req, res) => {
  try {
    const { Verification } = require("../models");
    const { isPrivateId, signedPrivateUrl } = require("../utils/storage");
    const doc = await Verification.findById(req.params.id).select("images").lean();
    if (!doc) return res.status(404).json({ status: "failed", message: "Not found" });
    const urls = [];
    for (const src of doc.images || []) {
      urls.push(isPrivateId(src) ? await signedPrivateUrl(src, 600) : src);
    }
    res.json({ status: "success", urls });
  } catch (error) {
    console.error(error);
    res.status(500).json({ status: "failed", message: "Error. Try again" });
  }
});
router.patch("/:id", verifyAdmin, updateVerification);

// Permanent removal, including the submitted ID photos. Registered before
// /:id so the literal path is not captured as an id.
router.post("/deleteMany", verifyAdmin, deleteManyVerifications);
router.delete("/:id", verifyAdmin, deleteVerification);

module.exports = router;
