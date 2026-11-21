const express = require("express");
const { addLinkRainbow, updateLinkRainbow } = require("../rainbow/controller");
const { getLinksRainbow } = require("../rainbow/service");

const verifyAdmin = require("../middleware/adminCheck");

const router = express.Router();

// Changing the promo text is an admin action. These two used to be open to
// anyone, so a visitor could rewrite the ad shown on every ad page.
router.post("/", verifyAdmin, addLinkRainbow);
router.get("/", getLinksRainbow);
router.patch("/:id", verifyAdmin, updateLinkRainbow);

module.exports = router;
