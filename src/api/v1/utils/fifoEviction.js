/**
 * First-in, first-out clean-up for the free storage pool.
 *
 * When the pool is nearly full, the OLDEST ads (and their photos) are deleted
 * first, so new posts can always be saved. Boosted/premium ads are never
 * evicted. If that is not enough, the oldest blog posts go next.
 *
 * Only does anything when the storage pool is configured (STORAGE_POOL).
 */
const { Product, Blogs } = require("../models");
const { deleteProductImages } = require("./productImages");
const { resolveFileId, deleteOne } = require("./imagekitStore");
const { isPoolConfigured, poolUsage } = require("./storagePool");

const BATCH = 25;
// Stop clearing once usage is back under this share of the pool.
const TARGET_RATIO = 0.85;

/**
 * Free at least `bytesNeeded` bytes, and get back under the target share.
 * Returns { deletedAds, deletedBlogs, freed }.
 */
async function evictOldest(bytesNeeded = 0) {
  const result = { deletedAds: 0, deletedBlogs: 0, freed: 0 };
  if (!isPoolConfigured()) return result;

  const startUsage = await poolUsage();
  const enough = async () => {
    const now = await poolUsage();
    result.freed = startUsage.used - now.used;
    return result.freed >= bytesNeeded && now.ratio <= TARGET_RATIO;
  };
  if (await enough()) return result;

  // 1. Oldest ads that are not boosted.
  for (;;) {
    const batch = await Product.find({ isPremium: { $ne: true } })
      .sort({ createdAt: 1 })
      .limit(BATCH)
      .lean()
      .exec();
    if (batch.length === 0) break;
    for (const ad of batch) {
      await deleteProductImages(ad);
      await Product.deleteOne({ _id: ad._id });
      result.deletedAds += 1;
      if (await enough()) return result;
    }
  }

  // 2. Oldest blog posts, if ads alone were not enough.
  for (;;) {
    const batch = await Blogs.find({}).sort({ createdAt: 1 }).limit(BATCH).lean().exec();
    if (batch.length === 0) break;
    for (const blog of batch) {
      const url = blog.image;
      if (url && url !== "empty" && url !== "undefined") {
        await deleteOne(await resolveFileId(url));
      }
      await Blogs.deleteOne({ _id: blog._id });
      result.deletedBlogs += 1;
      if (await enough()) return result;
    }
  }
  return result;
}

/** For the daily cron: clear space if the pool is over 90% full. */
async function ensureHeadroom() {
  if (!isPoolConfigured()) return null;
  const usage = await poolUsage();
  if (usage.ratio < 0.9) return null;
  return evictOldest(0);
}

module.exports = { evictOldest, ensureHeadroom };
