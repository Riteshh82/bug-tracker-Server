'use strict';

/**
 * Pure project-RBAC helpers (no DB access) so the permission matrix can be
 * unit-tested directly. Roles are per-project; the project owner is implicit
 * (Project.owner) and every other participant has a ProjectMember record.
 * Legacy Project.members entries without a record default to "developer".
 */

const ROLES = ['owner', 'admin', 'qa', 'developer', 'viewer'];
const MEMBER_ROLES = ['admin', 'qa', 'developer', 'viewer'];
const LEGACY_MEMBER_ROLE = 'developer';

const isValidRole = (role) => ROLES.includes(role);
const isMemberRole = (role) => MEMBER_ROLES.includes(role);
const isNonViewer = (role) => isValidRole(role) && role !== 'viewer';
const isOwnerOrAdmin = (role) => role === 'owner' || role === 'admin';

/**
 * Action matrix. Each action lists the roles allowed to perform it.
 * Reporter/author-scoped rules (bug delete/restore, comment edit/delete)
 * are layered on top in canDeleteBug/canEditComment below.
 */
const ACTION_ROLES = {
  view: ROLES,
  'project.view': ROLES,
  'project.update': ['owner', 'admin'],
  'project.delete': ['owner'],
  'members.view': ROLES,
  'members.manage': ['owner', 'admin'],
  'module.view': ROLES,
  'module.create': ['owner', 'admin', 'qa', 'developer'],
  'module.update': ['owner', 'admin', 'qa', 'developer'],
  'module.delete': ['owner', 'admin'],
  'feature.view': ROLES,
  'feature.create': ['owner', 'admin', 'qa', 'developer'],
  'feature.update': ['owner', 'admin', 'qa', 'developer'],
  'feature.delete': ['owner', 'admin'],
  'bug.view': ROLES,
  'bug.create': ['owner', 'admin', 'qa', 'developer'],
  'bug.update': ['owner', 'admin', 'qa', 'developer'],
  'bug.bulkUpdate': ['owner', 'admin', 'qa', 'developer'],
  'bug.import': ['owner', 'admin', 'qa', 'developer'],
  'bug.delete': ['owner', 'admin'], // + reporter (non-viewer, own bug)
  'bug.restore': ['owner', 'admin'], // + reporter (non-viewer, own bug)
  'bug.export': ['owner', 'admin', 'qa', 'developer'],
  'comment.view': ROLES,
  'comment.create': ['owner', 'admin', 'qa', 'developer'],
  'comment.edit': ['owner', 'admin'], // + author
  'comment.delete': ['owner', 'admin'], // + author
  'dashboard.view': ROLES,
  'notifications.view': ROLES,
  'audit.view': ['owner', 'admin'],
};

const hasPermission = (role, action) =>
  Boolean(ACTION_ROLES[action]) && ACTION_ROLES[action].includes(role);

/** Boolean permission flags for API responses (myRole + permissions). */
const getPermissions = (role) => {
  const can = (action) => hasPermission(role, action);
  return {
    // Generic / action-named flags
    view: can('view'),
    projectUpdate: can('project.update'),
    projectDelete: can('project.delete'),
    membersManage: can('members.manage'),
    moduleCreate: can('module.create'),
    moduleUpdate: can('module.update'),
    moduleDelete: can('module.delete'),
    featureCreate: can('feature.create'),
    featureUpdate: can('feature.update'),
    featureDelete: can('feature.delete'),
    bugCreate: can('bug.create'),
    bugUpdate: can('bug.update'),
    bugBulkUpdate: can('bug.bulkUpdate'),
    bugImport: can('bug.import'),
    bugDelete: can('bug.delete'),
    bugRestore: can('bug.restore'),
    bugExport: can('bug.export'),
    commentCreate: can('comment.create'),
    auditView: can('audit.view'),
    // canX aliases (same values, convenient for clients)
    canView: can('view'),
    canUpdateProject: can('project.update'),
    canDeleteProject: can('project.delete'),
    canManageMembers: can('members.manage'),
    canCreateModule: can('module.create'),
    canUpdateModule: can('module.update'),
    canDeleteModule: can('module.delete'),
    canCreateFeature: can('feature.create'),
    canUpdateFeature: can('feature.update'),
    canDeleteFeature: can('feature.delete'),
    canCreateBug: can('bug.create'),
    canUpdateBug: can('bug.update'),
    canBulkUpdateBugs: can('bug.bulkUpdate'),
    canImportBugs: can('bug.import'),
    canDeleteBug: can('bug.delete'),
    canRestoreBug: can('bug.restore'),
    canExportBugs: can('bug.export'),
    canCreateComment: can('comment.create'),
    canViewAudit: can('audit.view'),
    isOwner: role === 'owner',
    isViewer: role === 'viewer',
  };
};

const idOf = (value) => (value && value._id ? value._id : value);
const sameId = (a, b) => Boolean(a && b) && String(idOf(a)) === String(idOf(b));

/**
 * Resolve a user's project role from plain data (pure; used by tests and as
 * the rule the DB layer follows):
 *  - Project.owner            -> 'owner' (implicit, never a ProjectMember)
 *  - ProjectMember record     -> its role
 *  - legacy Project.members[] -> 'developer'
 *  - otherwise                -> null (non-member)
 */
const resolveRole = ({ project, userId, memberRecord = null } = {}) => {
  if (!project || !userId || project.isDeleted) return null;
  if (sameId(project.owner, userId)) return 'owner';
  if (memberRecord && isMemberRole(memberRecord.role)) return memberRecord.role;
  if ((project.members || []).some((member) => sameId(member, userId))) {
    return LEGACY_MEMBER_ROLE;
  }
  return null;
};

/**
 * Whether actorRole may add/change/remove a member. Admins manage members
 * but can never modify the owner or grant the owner role (owner is implicit
 * and cannot be granted by anyone through the members API).
 */
const canManageMember = (actorRole, { targetRole = null, newRole = null } = {}) => {
  if (!hasPermission(actorRole, 'members.manage')) return false;
  if (targetRole === 'owner') return false;
  if (newRole === 'owner') return false;
  if (newRole !== null && !isMemberRole(newRole)) return false;
  return true;
};

/** Bug delete/restore: owner/admin, or the reporter when not a viewer. */
const canDeleteBug = (role, isReporter) =>
  isOwnerOrAdmin(role) || (Boolean(isReporter) && isNonViewer(role));
const canRestoreBug = canDeleteBug;

/** Comment edit/delete: the author, or owner/admin. */
const canEditComment = (role, isAuthor) =>
  isOwnerOrAdmin(role) || (Boolean(isAuthor) && isValidRole(role));
const canDeleteComment = canEditComment;

module.exports = {
  ROLES,
  MEMBER_ROLES,
  LEGACY_MEMBER_ROLE,
  ACTION_ROLES,
  isValidRole,
  isMemberRole,
  isNonViewer,
  isOwnerOrAdmin,
  hasPermission,
  getPermissions,
  resolveRole,
  canManageMember,
  canDeleteBug,
  canRestoreBug,
  canEditComment,
  canDeleteComment,
};
