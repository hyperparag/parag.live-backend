const mongoose = require("mongoose");
const { Schema, model } = require("mongoose");

const userSchema = Schema(
  {
    firstName: { type: String, trim: true },
    lastName: { type: String, trim: true },
    email: { type: String, trim: true, lowerCase: true },
    phone: { type: String, trim: true },
    password: {
      type: String,
    },
    month: { type: String },
    avater: { type: String, default: "avater" },
    role: { type: String, default: "user" },
    address: {
      country: { type: String, default: undefined },
      regionName: { type: String, default: undefined },
      zipCode: { type: String, default: undefined },
      city: { type: String, default: undefined },
    },
    // When the user last chose their home city. Posting in the home city is
    // free, so it cannot be changed again until the cool-down has passed.
    homeCityChangedAt: { type: Date },
    // When an admin last sent this user the Trustpilot review link.
    trustpilotInvitedAt: { type: Date },
    // Password reset: only a hash of the emailed token is kept.
    resetTokenHash: { type: String },
    resetTokenExpires: { type: Date },
    resetRequestedAt: { type: Date },
    isDelete: { type: Boolean, default: false },
    credit: { type: Number, default: 0 },
    // Referral program. referralCode is this user's own shareable code;
    // referredBy points at the user whose code they used when buying credits.
    referralCode: { type: String, trim: true, uppercase: true },
    referredBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null },
    // Lifetime bonus earned, and how much of it has been moved into posting
    // credit. Available to convert = referralEarnings - referralConverted.
    referralEarnings: { type: Number, default: 0 },
    referralConverted: { type: Number, default: 0 },
  },
  { timestamps: true }
);

userSchema.index({ referralCode: 1 }, { unique: true, sparse: true });
userSchema.index({ referredBy: 1 });

module.exports = model("User", userSchema);
