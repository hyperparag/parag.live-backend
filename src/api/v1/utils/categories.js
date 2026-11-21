// The only categories on the site. Keep in step with
// skipthegames/component/utils/categories.js.
//
// A post stores the same value in `category` and `subCategory`; the listing
// API filters on `subCategory`.
const CATEGORIES = ["Community", "Dating", "Marketplace", "Services"];

const isValidCategory = (value) => CATEGORIES.includes(value);

module.exports = { CATEGORIES, isValidCategory };
