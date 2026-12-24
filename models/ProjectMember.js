const mongoose = require('mongoose');
const { MEMBER_ROLES } = require('../utils/permissions');

/**
 * Per-project role for a non-owner participant. The owner is implicit via
 * Project.owner and never has a ProjectMember record. Project.members[]
 * (ObjectId array) is kept in sync with these records for backward
 * compatibility; legacy entries without a record default to 'developer'
 * and are backfilled on first access.
 */
const projectMemberSchema = new mongoose.Schema(
  {
    project: { type: mongoose.Schema.Types.ObjectId, ref: 'Project', required: true },
    user: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
    role: { type: String, enum: MEMBER_ROLES, default: 'developer', required: true },
    joinedAt: { type: Date, default: Date.now },
  },
  { timestamps: true }
);

projectMemberSchema.index({ project: 1, user: 1 }, { unique: true });
projectMemberSchema.index({ user: 1, project: 1 });

module.exports = mongoose.model('ProjectMember', projectMemberSchema);
