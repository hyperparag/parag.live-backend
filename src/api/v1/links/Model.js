const { Schema, model } = require('mongoose');

// `shemale`, `meet` and `live` are the old escort-era URL fields. They are no
// longer shown anywhere; the header bar now reads label1/url1 .. label3/url3.
const countrySchema = Schema(
  {
    shemale: { type: String },
    meet: { type: String },
    live: { type: String },
    header: { type: String },
    label1: { type: String, trim: true, maxlength: 40 },
    url1: { type: String, trim: true },
    label2: { type: String, trim: true, maxlength: 40 },
    url2: { type: String, trim: true },
    label3: { type: String, trim: true, maxlength: 40 },
    url3: { type: String, trim: true },
    isDelete: { type: Boolean, default: false },
  },
  { timestamps: true }
);

module.exports = model('links', countrySchema);
