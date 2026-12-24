'use strict';

/** Pure helpers for PATCH /api/bugs/bulk validation/normalization. */

const { STATUSES, SEVERITIES, ENVIRONMENTS, PRIORITIES } = require('./workflow');
const { isValidObjectId, pick } = require('./helpers');

const BULK_UPDATE_FIELDS = [
  'status', 'priority', 'severity', 'assignedTo', 'dueDate', 'environment', 'buildVersion',
];
const MAX_BULK_IDS = 100;

/**
 * Validate the bulk request envelope. Returns { ids, updates } with ids
 * deduped (order preserved) and updates normalized, or { error }.
 * Per-bug checks (membership, transitions, assignee participation) happen
 * in the controller and land in the response's `failed` list instead.
 */
const normalizeBulkRequest = (body) => {
  if (!body || typeof body !== 'object') return { error: 'Request body is required' };
  const { ids, updates } = body;
  if (!Array.isArray(ids) || ids.length === 0) {
    return { error: 'ids must be a non-empty array' };
  }
  if (ids.length > MAX_BULK_IDS) {
    return { error: `Too many ids (max ${MAX_BULK_IDS})` };
  }
  const deduped = [...new Set(ids.map((id) => String(id)))];
  const normalized = normalizeBulkUpdates(updates);
  if (normalized.error) return normalized;
  return { ids: deduped, updates: normalized.updates };
};

const normalizeBulkUpdates = (updates) => {
  if (!updates || typeof updates !== 'object' || Array.isArray(updates)) {
    return { error: 'updates must be an object' };
  }
  const data = pick(updates, BULK_UPDATE_FIELDS);
  if (Object.keys(data).length === 0) {
    return { error: `updates must include at least one of: ${BULK_UPDATE_FIELDS.join(', ')}` };
  }
  if (data.status !== undefined && !STATUSES.includes(data.status)) {
    return { error: 'Invalid status' };
  }
  if (data.priority !== undefined && !PRIORITIES.includes(data.priority)) {
    return { error: 'Invalid priority' };
  }
  if (data.severity !== undefined && !SEVERITIES.includes(data.severity)) {
    return { error: 'Invalid severity' };
  }
  if (data.environment !== undefined && !ENVIRONMENTS.includes(data.environment)) {
    return { error: 'Invalid environment' };
  }
  if (data.buildVersion !== undefined) {
    if (data.buildVersion === null) data.buildVersion = '';
    else if (typeof data.buildVersion !== 'string' || data.buildVersion.length > 100) {
      return { error: 'buildVersion must be a string (max 100 characters)' };
    } else data.buildVersion = data.buildVersion.trim();
  }
  if (data.assignedTo !== undefined) {
    if (data.assignedTo === '' || data.assignedTo === 'null') data.assignedTo = null;
    if (data.assignedTo !== null && !isValidObjectId(String(data.assignedTo))) {
      return { error: 'Invalid assignedTo' };
    }
  }
  if (data.dueDate !== undefined) {
    if (data.dueDate === '' || data.dueDate === 'null') data.dueDate = null;
    if (data.dueDate !== null) {
      const parsed = new Date(data.dueDate);
      if (Number.isNaN(parsed.getTime())) return { error: 'Invalid dueDate' };
      data.dueDate = parsed;
    }
  }
  return { updates: data };
};

module.exports = { BULK_UPDATE_FIELDS, MAX_BULK_IDS, normalizeBulkRequest, normalizeBulkUpdates };
