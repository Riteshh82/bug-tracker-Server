const mongoose = require('mongoose');

const moduleSchema = new mongoose.Schema({
  name: { type: String, required: true, trim: true },
  description: { type: String, default: '' },
  project: { type: mongoose.Schema.Types.ObjectId, ref: 'Project', required: true },
  isDeleted: { type: Boolean, default: false },
}, { timestamps: true });

moduleSchema.index({ project: 1, isDeleted: 1 });

module.exports = mongoose.model('Module', moduleSchema);
