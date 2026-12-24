const Project = require('../models/Project');
const { isValidObjectId } = require('./helpers');

const idOf = (value) => (value && value._id ? value._id : value);
const sameId = (a, b) => Boolean(a && b) && String(idOf(a)) === String(idOf(b));

const isProjectOwner = (project, userId) => sameId(project && project.owner, userId);

const canAccessProject = (project, userId) =>
  Boolean(project) &&
  !project.isDeleted &&
  (isProjectOwner(project, userId) ||
    (project.members || []).some((member) => sameId(member, userId)));

/**
 * Load a project only when the user may access it. Returns null for a missing,
 * deleted, malformed or inaccessible project so callers can answer a uniform
 * 404 without leaking whether another team's project exists.
 */
const getAccessibleProject = async (projectId, userId) => {
  if (!isValidObjectId(String(projectId || ''))) return null;
  const project = await Project.findById(projectId);
  return canAccessProject(project, userId) ? project : null;
};

/** Ids of every non-deleted project the user owns or belongs to. */
const getUserProjectIds = async (userId) => {
  const projects = await Project.find({
    $or: [{ owner: userId }, { members: userId }],
    isDeleted: false,
  }).select('_id');
  return projects.map((p) => p._id);
};

/** True when userId is the project owner or one of its members. */
const isProjectParticipant = (project, userId) =>
  isProjectOwner(project, userId) ||
  (project.members || []).some((member) => sameId(member, userId));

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
  getAccessibleProject,
  getUserProjectIds,
  isProjectParticipant,
  notFound,
  badRequest,
  forbidden,
};
