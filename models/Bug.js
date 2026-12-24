const mongoose = require('mongoose');
const Counter = require('./Counter');

const bugSchema = new mongoose.Schema({
  bugId: { type: String, unique: true },
  title: { type: String, required: true, trim: true },
  description: { type: String, default: '' },
  stepsToReproduce: { type: String, default: '' },
  expectedResult: { type: String, default: '' },
  actualResult: { type: String, default: '' },
  priority: {
    type: String,
    enum: ['Blocker', 'High', 'Medium', 'Low'],
    default: 'Medium',
  },
  type: {
    type: String,
    enum: ['Bug', 'Suggestion', 'Improvement'],
    default: 'Bug',
  },
  status: {
    type: String,
    enum: ['Open', 'Assigned', 'In Progress', 'Fixed', 'Ready for Retest', 'Verified', 'Resolved', 'Closed', 'Reopened'],
    default: 'Open',
  },
  severity: {
    type: String,
    enum: ['Critical', 'Major', 'Minor', 'Trivial'],
    default: 'Major',
  },
  environment: {
    type: String,
    enum: ['Production', 'Staging', 'QA', 'Development', 'Local', 'Other'],
    default: 'QA',
  },
  buildVersion: { type: String, default: '', trim: true, maxlength: 100 },
  dueDate: { type: Date, default: null },
  watchers: [{ type: mongoose.Schema.Types.ObjectId, ref: 'User' }],
  assignedTo: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
  createdBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
  project:   { type: mongoose.Schema.Types.ObjectId, ref: 'Project', required: true },
  module:    { type: mongoose.Schema.Types.ObjectId, ref: 'Module', default: null },
  feature:   { type: mongoose.Schema.Types.ObjectId, ref: 'Feature', default: null },
  screenshots: [{ url: String, filename: String }],
  tags: [{ type: String }],
  isDeleted: { type: Boolean, default: false },
  deletedAt: { type: Date, default: null },
  history: [
    {
      field:     String,
      oldValue:  mongoose.Schema.Types.Mixed,
      newValue:  mongoose.Schema.Types.Mixed,
      changedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
      changedAt: { type: Date, default: Date.now },
    },
  ],
}, { timestamps: true });

bugSchema.index({ project: 1, isDeleted: 1, status: 1, createdAt: -1 });
bugSchema.index({ project: 1, isDeleted: 1, priority: 1 });
bugSchema.index({ assignedTo: 1, isDeleted: 1 });
bugSchema.index({ module: 1, isDeleted: 1 });
bugSchema.index({ feature: 1, isDeleted: 1 });
bugSchema.index({ project: 1, isDeleted: 1, severity: 1 });
bugSchema.index({ project: 1, isDeleted: 1, environment: 1 });
bugSchema.index({ project: 1, isDeleted: 1, dueDate: 1 });
bugSchema.index({ watchers: 1, isDeleted: 1 });

// Atomic bugId via a Counter document ($inc is a single atomic operation, so
// concurrent creates can never receive the same number). On first use the
// counter is seeded above the highest existing BUG-<n> so pre-existing data
// cannot collide with new ids.
bugSchema.pre('save', async function (next) {
  if (this.bugId) return next();
  try {
    let counter = await Counter.findById('bugId');
    if (!counter) {
      const [last] = await mongoose.model('Bug').aggregate([
        { $match: { bugId: /^BUG-\d+$/ } },
        { $project: { num: { $toInt: { $substrCP: ['$bugId', 4, 20] } } } },
        { $sort: { num: -1 } },
        { $limit: 1 },
      ]);
      const seed = last ? last.num : 0;
      try {
        counter = await Counter.create({ _id: 'bugId', seq: seed });
      } catch (err) {
        if (err.code !== 11000) throw err; // another create seeded it first
      }
    }
    const updated = await Counter.findByIdAndUpdate(
      'bugId',
      { $inc: { seq: 1 } },
      { new: true, upsert: true }
    );
    this.bugId = `BUG-${String(updated.seq).padStart(3, '0')}`;
    next();
  } catch (err) {
    next(err);
  }
});

module.exports = mongoose.model('Bug', bugSchema);
