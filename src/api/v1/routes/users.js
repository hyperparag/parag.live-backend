const express = require("express");
const {
  addUser,
  getUser,
  getUsers,
  updateUser,
  deleteUser,
  updateUserAddress,
  updatePassword,
  updateCredit,
  giveBonus,
  saveUserController,
} = require("../users/controller");
const {
  addUserService,
  getUsersService,
  signinUsers,
  increaseUserCredit,
  saveUser,
  forgotPassword,
  resetPassword,
} = require("../users/services");
const { convertReferralEarnings } = require("../utils/referral");
const verifyToken = require("../middleware/checkLogin");
const verifyAdmin = require("../middleware/adminCheck");

const router = express.Router();

// A user may change only their own record; admins may change anyone's. This
// PATCH used to be open, so any visitor could rewrite another user's name,
// email or avatar.
const selfOrAdmin = (req, res, next) => {
  const d = req.decoded || {};
  if (d.role === "admin" || d.role === "superAdmin") return next();
  if (String(d._id) === String(req.params.id)) return next();
  return res.status(403).json({ message: "Forbidden" });
};

router.post("/", addUserService);
router.post("/login", signinUsers);
router.post("/save", saveUser);
router.post("/forgot-password", forgotPassword);
router.post("/reset-password", resetPassword);
// Turn referral earnings into posting credit (amount optional = all of it).
router.post("/referral/convert", verifyToken, async (req, res) => {
  try {
    const result = await convertReferralEarnings({
      userId: req.decoded?._id,
      amount: req.body?.amount,
    });
    res.status(result.code).json(result);
  } catch (error) {
    console.error(error);
    res.status(500).json({ ok: false, code: 500, message: "Error. Try again" });
  }
});
// Admin: send a bonus ("earn" or "credit") to a list of selected users.
router.post("/bonus", verifyAdmin, giveBonus);
router.get("/", verifyAdmin, getUsersService);

// The signed-in user sets their own home city. Ads in the home city are free;
// ads in any other city cost credits. A user who already has a home city can
// change it only once every HOME_CITY_COOLDOWN_DAYS days (admins can always
// change it through /address/:id).
const HOME_CITY_COOLDOWN_DAYS = 30;
router.patch("/home-city", verifyToken, async (req, res) => {
  try {
    const { User } = require("../models");
    const city = String(req.body?.city || "").trim().slice(0, 100);
    const country = String(req.body?.country || "").trim().slice(0, 100);
    if (!city) {
      return res
        .status(422)
        .json({ status: "failed", message: "Choose your city" });
    }
    const user = await User.findById(req.decoded?._id).exec();
    if (!user) {
      return res
        .status(404)
        .json({ status: "failed", message: "Account not found" });
    }

    const hasCity = Boolean(user.address && user.address.city);
    const changedAt = user.homeCityChangedAt
      ? user.homeCityChangedAt.getTime()
      : 0;
    const nextChange = changedAt + HOME_CITY_COOLDOWN_DAYS * 24 * 3600 * 1000;
    if (hasCity && changedAt && Date.now() < nextChange) {
      return res.status(403).json({
        status: "failed",
        message: `You can change your home city again on ${new Date(
          nextChange,
        ).toDateString()}.`,
      });
    }

    user.address = user.address || {};
    user.address.city = city;
    if (country) user.address.country = country;
    user.homeCityChangedAt = new Date();
    await user.save();
    res.status(200).json({ status: "success", city, country });
  } catch (error) {
    console.error(error);
    res.status(500).json({ status: "failed", message: "Error. Try again" });
  }
});

// Admin: email a user the Trustpilot review link. Sent to anyone the admin
// picks, with no reward attached (Trustpilot's rules do not allow paying for
// reviews or inviting only happy customers).
router.post("/:id/trustpilot", verifyAdmin, async (req, res) => {
  const { User } = require("../models");
  const { sendMail, mailConfigured } = require("../utils/mailer");
  const reviewUrl = process.env.TRUSTPILOT_REVIEW_URL;
  if (!reviewUrl) {
    return res.status(503).json({
      status: "failed",
      message: "TRUSTPILOT_REVIEW_URL is not set on the server.",
    });
  }
  try {
    const user = await User.findOne({ _id: req.params.id, isDelete: false })
      .select("firstName email trustpilotInvitedAt")
      .exec();
    if (!user || !user.email) {
      return res
        .status(404)
        .json({ status: "failed", message: "User or email not found" });
    }
    if (!mailConfigured()) {
      return res.status(503).json({
        status: "failed",
        message: "Email is not set up on the server (SMTP_* variables).",
        reviewUrl,
      });
    }
    const name = user.firstName || "there";
    await sendMail({
      to: user.email,
      subject: "How was your experience on Parag?",
      text: `Hi ${name},

Thanks for using Parag. If you have a minute, we would value an honest review of your experience:
${reviewUrl}

Good or bad, your feedback helps us improve.

The Parag team`,
    });
    user.trustpilotInvitedAt = new Date();
    await user.save();
    res.status(200).json({ status: "success", message: "Review link sent" });
  } catch (error) {
    console.error(error);
    res.status(500).json({ status: "failed", message: "Could not send the email" });
  }
});

router.get("/:id", getUser);
router.patch("/:id", verifyToken, selfOrAdmin, updateUser);
// Adding credit by hand is an admin action; it was open to anyone.
router.patch("/add-credit/:id", verifyAdmin, updateCredit);
// Used by the admin panel. It used to be open to anyone.
router.patch("/address/:id", verifyToken, selfOrAdmin, updateUserAddress);
router.patch("/password/:id", verifyToken, updatePassword);
router.delete("/:id", verifyAdmin, deleteUser);

module.exports = router;
