'use strict';

const mongoose = require('mongoose');
const Project = require('../models/Project');
const ProjectMember = require('../models/ProjectMember');
const { isValidObjectId } = require('./helpers');
const {
  LEGACY_MEMBER_ROLE,
  getPermissions,
  hasPermission,
  resolveRole,
} = require('./permissions');

const idOf = (value) => (value && value._id ? value._id : value);
const sameId = (a, b) => Boolean(a && b) && String(idOf(a)) === String(idOf(b));

const isProjectOwner = (project, userId) => sameId(project && project.owner, userId);

/** True when userId is the project owner or in the legacy members array. */
const isProjectParticipant = (project, userId) =>
  Boolean(project) &&
  (isProjectOwner(project, userId) ||
    (project.members || []).some((member) => sameId(member, userId)));

const canAccessProject = (project, userId) =>
  Boolean(project) && !project.isDeleted && isProjectParticipant(project, userId);

/**
 * Best-effort sync between Project.members[] and ProjectMember records for
 * one user: a legacy array entry gets a 'developer' record, and a record
 * missing from the array is added back. Failures never block access — the
 * role resolution below already handles both shapes.
 */
const syncMemberRecord = async (project, userId, existingRecord) => {
  try {
    const inArray = (project.members || []).some((m) => sameId(m, userId));
    if (inArray && !existingRecord) {
      await ProjectMember.updateOne(
        { project: project._id, user: userId },
        {
          $setOnInsert: {
            project: project._id,
            user: userId,
            role: LEGACY_MEMBER_ROLE,
            joinedAt: project.createdAt || new Date(),
          },
        },
        { upsert: true }
      );
    } else if (!inArray && existingRecord) {
      await Project.updateOne(
        { _id: project._id },
        { $addToSet: { members: userId } }
      );
      project.members = [...(project.members || []), userId];
    }
  } catch (err) {
    console.error('ProjectMember sync failed:', err.message);
  }
};

/**
 * Load a project plus the caller's role/permissions. Returns null for a
 * missing, deleted, malformed or non-member project so callers answer a
 * uniform 404 without leaking whether another team's project exists.
 * Insufficient role for a specific action is the caller's 403.
 */
const getProjectAccess = async (projectId, userId) => {
  if (!isValidObjectId(String(projectId || ''))) return null;
  const project = await Project.findById(projectId);
  if (!project || project.isDeleted) return null;

  if (isProjectOwner(project, userId)) {
    return { project, role: 'owner', permissions: getPermissions('owner') };
  }
  const record = await ProjectMember.findOne({ project: project._id, user: userId });
  const role = resolveRole({ project, userId, memberRecord: record });
  if (!role) return null;
  await syncMemberRecord(project, userId, record);
  return { project, role, permissions: getPermissions(role) };
};

/** Backward-compatible loader: project document only, or null (404). */
const getAccessibleProject = async (projectId, userId) => {
  const access = await getProjectAccess(projectId, userId);
  return access ? access.project : null;
};

/**
 * Map of projectId -> role for every non-deleted project the user owns or
 * belongs to (legacy array entries default to 'developer').
 */
const getUserProjectRoles = async (userId) => {
  const [projects, records] = await Promise.all([
    Project.find({
      $or: [{ owner: userId }, { members: userId }],
      isDeleted: false,
    }).select('_id owner members'),
    ProjectMember.find({ user: userId }).select('project role'),
  ]);
  const recordByProject = new Map(records.map((r) => [String(r.project), r]));
  const roles = new Map();
  for (const project of projects) {
    const role = resolveRole({
      project,
      userId,
      memberRecord: recordByProject.get(String(project._id)) || null,
    });
    if (role) roles.set(String(project._id), role);
  }
  const missing = records.filter((r) => !roles.has(String(r.project)));
  if (missing.length) {
    const extra = await Project.find({
      _id: { $in: missing.map((r) => r.project) },
      isDeleted: false,
    }).select('_id');
    const live = new Set(extra.map((p) => String(p._id)));
    for (const record of missing) {
      if (live.has(String(record.project))) roles.set(String(record.project), record.role);
    }
  }
  return roles;
};

/**
 * Cast id-like values to ObjectIds, dropping anything invalid.
 * Aggregation pipelines are NOT cast by Mongoose, so string ids in a
 * $match silently match nothing (dashboard charts rendered empty while
 * countDocuments stats, which are cast, looked healthy).
 */
const toObjectIds = (ids) =>
  (ids || [])
    .filter((id) => isValidObjectId(String(idOf(id) || '')))
    .map((id) => new mongoose.Types.ObjectId(String(idOf(id))));

/** ObjectIds of every non-deleted project the user owns or belongs to. */
const getUserProjectIds = async (userId) => {
  const roles = await getUserProjectRoles(userId);
  return toObjectIds([...roles.keys()]);
};

/**
 * Ensure every legacy members[] entry has a ProjectMember record (default
 * 'developer', joinedAt approximated by project creation) and every record
 * is reflected in members[]. Returns the project's member records.
 * Best-effort: sync failures are logged, records are still returned.
 */
const ensureMemberRecords = async (project) => {
  let records = await ProjectMember.find({ project: project._id });
  try {
    const recorded = new Set(records.map((r) => String(r.user)));
    const legacy = (project.members || []).filter(
      (m) => !recorded.has(String(idOf(m))) && !sameId(m, project.owner)
    );
    if (legacy.length) {
      await ProjectMember.bulkWrite(
        legacy.map((userId) => ({
          updateOne: {
            filter: { project: project._id, user: idOf(userId) },
            update: {
              $setOnInsert: {
                project: project._id,
                user: idOf(userId),
                role: LEGACY_MEMBER_ROLE,
                joinedAt: project.createdAt || new Date(),
              },
            },
            upsert: true,
          },
        })),
        { ordered: false }
      );
      records = await ProjectMember.find({ project: project._id });
    }
    const inArray = new Set((project.members || []).map((m) => String(idOf(m))));
    const missingFromArray = records
      .map((r) => r.user)
      .filter((userId) => !inArray.has(String(userId)) && !sameId(userId, project.owner));
    if (missingFromArray.length) {
      await Project.updateOne(
        { _id: project._id },
        { $addToSet: { members: { $each: missingFromArray } } }
      );
      project.members = [...(project.members || []), ...missingFromArray];
    }
  } catch (err) {
    console.error('ProjectMember backfill failed:', err.message);
  }
  return records;
};

/**
 * Participant check including ProjectMember records (for assignee/watcher/
 * mention validation, where the target may not be synced into members[]).
 */
const isParticipantAsync = async (project, userId) => {
  if (!project || !userId) return false;
  if (isProjectParticipant(project, userId)) return true;
  if (!isValidObjectId(String(userId))) return false;
  const record = await ProjectMember.findOne({ project: project._id, user: userId }).select('_id');
  return Boolean(record);
};

const notFound = (res, message) =>
  res.status(404).json({ success: false, message });
const badRequest = (res, message) =>
  res.status(400).json({ success: false, message });
const forbidden = (res, message) =>
  res.status(403).json({ success: false, message });

module.exports = {
  sameId,
  isProjectOwner,
  canAccessProject,
  getProjectAccess,
  getAccessibleProject,
  getUserProjectIds,
  getUserProjectRoles,
  toObjectIds,
  ensureMemberRecords,
  isProjectParticipant,
  isParticipantAsync,
  hasPermission,
  getPermissions,
  notFound,
  badRequest,
  forbidden,
};
