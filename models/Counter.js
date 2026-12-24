const mongoose = require('mongoose');

// Atomic sequence generator (e.g. for bugId). Incremented with
// findOneAndUpdate/$inc so concurrent creates cannot collide.
const counterSchema = new mongoose.Schema({
  _id: { type: String, required: true },
  seq: { type: Number, default: 0 },
});

module.exports = mongoose.models.Counter || mongoose.model('Counter', counterSchema);
