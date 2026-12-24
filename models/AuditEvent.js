const mongoose = require('mongoose');

/**
 * Append-only audit trail for key project actions (project/member/role,
 * bug status/assignment/delete/import, module/feature changes). Written
 * best-effort via utils/audit.js: a failed audit write never fails the
 * main action. Readable by project owner/admin only.
 */
const auditEventSchema = new mongoose.Schema(
  {
    project: { type: mongoose.Schema.Types.ObjectId, ref: 'Project', required: true },
    actor: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
    action: { type: String, required: true, trim: true, maxlength: 100 },
    entityType: { type: String, default: null, maxlength: 50 }, // 'Project'|'Bug'|'Module'|'Feature'|'Comment'|'ProjectMember'
    entityId: { type: mongoose.Schema.Types.ObjectId, default: null },
    metadata: { type: mongoose.Schema.Types.Mixed, default: {} },
  },
  { timestamps: true }
);

auditEventSchema.index({ project: 1, createdAt: -1 });
auditEventSchema.index({ project: 1, action: 1, createdAt: -1 });
auditEventSchema.index({ actor: 1, createdAt: -1 });

module.exports = mongoose.model('AuditEvent', auditEventSchema);
