/**
 * Count what is already stored in each storage-pool provider, so the pool
 * knows how full it really is. Run it once after setting STORAGE_POOL, and
 * again any time the buckets were changed outside the app.
 *
 *   node scripts/syncStorageUsage.js
 *
 * It lists every object under "uploads/" in each provider's bucket, records its
 * size, and sets the provider's used-bytes total.
 */
require("dotenv").config();
const mongoose = require("mongoose");
const { ListObjectsV2Command } = require("@aws-sdk/client-s3");
const { dbConnection } = require("../src/api/v1/config");
const {
  getProviders,
  StorageUsage,
  StoredFile,
} = require("../src/api/v1/utils/storagePool");

async function main() {
  await dbConnection();
  if (mongoose.connection.readyState !== 1) {
    throw new Error("Could not connect to the database");
  }
  // STORAGE_POOL entries, the R2_* bucket and the providers added in the admin
  // Storage page (the pool is only in use when at least one exists).
  const providers = await getProviders();
  if (providers.length === 0) {
    throw new Error("No storage pool is set up (STORAGE_POOL or an admin-added provider)");
  }

  for (const provider of providers) {
    let total = 0;
    let count = 0;
    let token;
    do {
      const page = await provider.client.send(
        new ListObjectsV2Command({
          Bucket: provider.bucket,
          Prefix: "uploads/",
          ContinuationToken: token,
        })
      );
      const ops = [];
      for (const object of page.Contents || []) {
        total += object.Size || 0;
        count += 1;
        ops.push({
          updateOne: {
            filter: { fileId: `pool:${provider.name}:${object.Key}` },
            update: {
              $set: { provider: provider.name, bytes: object.Size || 0 },
            },
            upsert: true,
          },
        });
      }
      if (ops.length) await StoredFile.bulkWrite(ops);
      token = page.IsTruncated ? page.NextContinuationToken : undefined;
    } while (token);

    await StorageUsage.updateOne(
      { provider: provider.name },
      { $set: { usedBytes: total } },
      { upsert: true }
    );
    const mb = (total / 1024 / 1024).toFixed(1);
    const quotaMb = (provider.quotaBytes / 1024 / 1024).toFixed(0);
    console.log(`${provider.name}: ${count} files, ${mb} MB used of ${quotaMb} MB`);
  }
}

main()
  .catch((error) => {
    console.error("FAILED:", error.message);
    process.exitCode = 1;
  })
  .finally(() => mongoose.disconnect().catch(() => {}));
