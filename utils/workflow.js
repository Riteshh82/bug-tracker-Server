'use strict';

/**
 * Pure bug-workflow helpers: statuses, allowed transitions and the
 * role rules for reaching particular statuses. No DB access.
 */

const STATUSES = [
  'Open',
  'Assigned',
  'In Progress',
  'Fixed',
  'Ready for Retest',
  'Verified',
  'Resolved',
  'Reopened',
  'Closed',
];

const TRANSITIONS = {
  Open: ['Assigned', 'In Progress', 'Closed'],
  Assigned: ['Open', 'In Progress', 'Closed'],
  'In Progress': ['Assigned', 'Fixed', 'Resolved', 'Closed', 'Open'],
  Fixed: ['Ready for Retest', 'Reopened', 'Closed'],
  'Ready for Retest': ['Verified', 'Reopened', 'In Progress'],
  Verified: ['Closed', 'Reopened'],
  Resolved: ['Ready for Retest', 'Verified', 'Reopened', 'Closed'],
  Reopened: ['Assigned', 'In Progress', 'Closed'],
  Closed: ['Reopened'],
};

const SEVERITIES = ['Critical', 'Major', 'Minor', 'Trivial'];
const ENVIRONMENTS = ['Production', 'Staging', 'QA', 'Development', 'Local', 'Other'];
const PRIORITIES = ['Blocker', 'High', 'Medium', 'Low'];

const isValidStatus = (status) => STATUSES.includes(status);

/**
 * Roles allowed to move a bug INTO a status:
 *  - Verified / Closed : owner, admin, qa
 *  - Fixed / Resolved  : any non-viewer
 *  - everything else   : any non-viewer (viewers change nothing)
 */
const rolesForTargetStatus = (status) => {
  if (status === 'Verified' || status === 'Closed') return ['owner', 'admin', 'qa'];
  return ['owner', 'admin', 'qa', 'developer'];
};

const canRoleSetStatus = (role, status) =>
  isValidStatus(status) && rolesForTargetStatus(status).includes(role);

/**
 * Transitions out of `from`. Without a role this is the structural graph
 * (including staying in the same status, which is always allowed). With a
 * role, targets that role may not set are filtered out; viewers get none.
 */
const allowedTransitions = (from, role) => {
  if (!isValidStatus(from)) return [];
  const targets = [from, ...(TRANSITIONS[from] || [])];
  if (role === undefined) return targets;
  if (role === 'viewer') return [];
  return targets.filter((to) => to === from || canRoleSetStatus(role, to));
};

/**
 * Validate a status change.
 * Returns { ok: true, allowed } or
 * { ok: false, reason: 'invalid'|'forbidden', allowed, message } where
 * 'invalid' = transition not in the graph (HTTP 400) and
 * 'forbidden' = graph allows it but the role may not set that status (403).
 * `allowed` is the structural list (same status + graph targets) so clients
 * can render the valid next states.
 */
const validateTransition = (from, to, role) => {
  const allowed = allowedTransitions(from);
  if (!isValidStatus(to)) {
    return { ok: false, reason: 'invalid', allowed, message: `Invalid status '${to}'` };
  }
  if (!isValidStatus(from)) {
    return { ok: false, reason: 'invalid', allowed: [], message: `Invalid current status '${from}'` };
  }
  if (from === to) {
    if (role === 'viewer') {
      return { ok: false, reason: 'forbidden', allowed, message: 'Viewers cannot change bug status' };
    }
    return { ok: true, allowed };
  }
  if (!allowed.includes(to)) {
    return {
      ok: false,
      reason: 'invalid',
      allowed,
      message: `Cannot move bug from '${from}' to '${to}'. Allowed: ${allowed.join(', ')}`,
    };
  }
  if (role !== undefined && !canRoleSetStatus(role, to)) {
    return {
      ok: false,
      reason: 'forbidden',
      allowed,
      message: `Role '${role}' cannot move a bug to '${to}'`,
    };
  }
  return { ok: true, allowed };
};

const canTransition = (from, to, role) => validateTransition(from, to, role).ok;

module.exports = {
  STATUSES,
  TRANSITIONS,
  SEVERITIES,
  ENVIRONMENTS,
  PRIORITIES,
  isValidStatus,
  rolesForTargetStatus,
  canRoleSetStatus,
  allowedTransitions,
  validateTransition,
  canTransition,
};
