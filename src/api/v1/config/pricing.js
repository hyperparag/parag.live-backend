/**
 * Single source of truth for every price and quota in the app.
 *
 * Before this file, PREMIUM_COST lived in product/service.js and the
 * multi-city rate existed only in the browser (postForm.js), which meant
 * multi-city ads were effectively free server-side.
 */
module.exports = {
  // premiumDay (hours) -> cost in credits. 7d / 14d / 30d.
  PREMIUM_COST: { 168: 7, 336: 10, 720: 15 },

  // Credits per city on an ad that covers two or more cities. An ad in any one
  // single city is free.
  MULTI_CITY_RATE: 0.05,

  // Reward when someone you referred signs up and gets their ID verified. It
  // depends on how many verified referrals you already have: small amounts, but
  // never zero. Paid as referral earnings (convertible to posting credit).
  REFERRAL_SIGNUP_TIERS: [
    { upTo: 9, reward: 0.05 }, // referrals 1-10
    { upTo: 49, reward: 0.1 }, // referrals 11-50
    { upTo: Infinity, reward: 0.2 }, // referrals 51+
  ],
  // At most this many signup rewards per referrer per day (stops farming).
  REFERRAL_SIGNUP_DAILY_CAP: 20,

  // Share of a referred user's purchase credited to the referrer.
  REFERRAL_SHARE: 0.5,
};
