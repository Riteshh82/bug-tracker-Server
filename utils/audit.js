'use strict';

const AuditEvent = require('../models/AuditEvent');

/**
 * Record an audit event. Best-effort by contract: any failure is logged and
 * swallowed so auditing can never break the main action.
 */
const recordAudit = async ({ project, actor, action, entityType = null, entityId = null, metadata = {} } = {}) => {
  try {
    if (!project || !actor || !action) return null;
    return await AuditEvent.create({
      project: project._id || project,
      actor: actor._id || actor,
      action,
      entityType,
      entityId: entityId ? entityId._id || entityId : null,
      metadata: metadata || {},
    });
  } catch (err) {
    console.error('Audit write failed:', err.message);
    return null;
  }
};

module.exports = { recordAudit };
