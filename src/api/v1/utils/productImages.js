/**
 * Deleting the stored images of an ad.
 *
 * Deleting an ad used to remove only the database row, so its photos stayed in
 * storage forever. Call this before removing a product.
 */
const { resolveFileId, deleteOne } = require("./imagekitStore");

const IMAGE_FIELDS = ["imgOne", "imgTwo", "imgThree", "imgFour"];

/** Returns how many stored files were removed. Never throws. */
async function deleteProductImages(product) {
  try {
    const ids = new Set(
      (product.imageFileIds || []).filter((id) => typeof id === "string" && id),
    );
    for (const field of IMAGE_FIELDS) {
      const url = product[field];
      if (!url || url === "empty") continue;
      const id = await resolveFileId(url);
      if (id) ids.add(id);
    }
    let removed = 0;
    for (const id of ids) {
      if (await deleteOne(id)) removed += 1;
    }
    return removed;
  } catch (error) {
    console.error("[storage] could not delete ad images:", error.message);
    return 0;
  }
}

module.exports = { deleteProductImages };
