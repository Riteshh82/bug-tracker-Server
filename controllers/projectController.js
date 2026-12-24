const Project = require('../models/Project');
const Module = require('../models/Module');
const Feature = require('../models/Feature');
const Bug = require('../models/Bug');
const User = require('../models/User');
const ActivityLog = require('../models/Activitylog.js');
const { pick, parsePagination, isValidObjectId } = require('../utils/helpers');
const {
  getAccessibleProject,
  isProjectOwner,
  sameId,
  notFound,
  badRequest,
  forbidden,
} = require('../utils/access');

const populateProject = (query) =>
  query.populate('owner', 'name email avatar').populate('members', 'name email avatar');

/** Validate a members array; returns deduped ids or null when invalid. */
const validateMembers = async (members, ownerId) => {
  if (!Array.isArray(members) || members.length > 100) return null;
  const ids = [...new Set(members.map((m) => String(m)))].filter(
    (id) => id !== String(ownerId)
  );
  if (ids.some((id) => !isValidObjectId(id))) return null;
  if (!ids.length) return [];
  const found = await User.countDocuments({ _id: { $in: ids }, isActive: true });
  return found === ids.length ? ids : null;
};

const getProjects = async (req, res, next) => {
  try {
    const { page, limit } = parsePagination(req.query.page, req.query.limit, {
      defaultLimit: 100,
      maxLimit: 100,
    });
    const filter = {
      $or: [{ owner: req.user._id }, { members: req.user._id }],
      isDeleted: false,
    };
    const total = await Project.countDocuments(filter);
    const projects = await populateProject(
      Project.find(filter).sort({ createdAt: -1 }).skip((page - 1) * limit).limit(limit)
    );
    res.json({
      success: true,
      count: projects.length,
      total,
      page,
      limit,
      pages: Math.ceil(total / limit),
      projects,
    });
  } catch (err) { next(err); }
};

const createProject = async (req, res, next) => {
  try {
    const data = pick(req.body, ['name', 'description', 'members']);
    if (typeof data.name !== 'string' || !data.name.trim()) {
      return badRequest(res, 'Project name is required');
    }
    if (data.description !== undefined && typeof data.description !== 'string') {
      return badRequest(res, 'Description must be a string');
    }
    const members = await validateMembers(data.members || [], req.user._id);
    if (members === null) return badRequest(res, 'Members must be active users');

    const project = await Project.create({
      name: data.name.trim(),
      description: data.description || '',
      owner: req.user._id,
      members,
    });
    await ActivityLog.create({
      entity: 'Project',
      entityId: project._id,
      action: 'created',
      performedBy: req.user._id,
    });
    res.status(201).json({ success: true, project });
  } catch (err) { next(err); }
};

const getProject = async (req, res, next) => {
  try {
    const project = await getAccessibleProject(req.params.id, req.user._id);
    if (!project) return notFound(res, 'Project not found');
    const populated = await populateProject(Project.findById(project._id));
    res.json({ success: true, project: populated });
  } catch (err) { next(err); }
};

const updateProject = async (req, res, next) => {
  try {
    const project = await getAccessibleProject(req.params.id, req.user._id);
    if (!project) return notFound(res, 'Project not found');

    const updates = pick(req.body, ['name', 'description', 'members']);
    if (updates.name !== undefined) {
      if (typeof updates.name !== 'string' || !updates.name.trim()) {
        return badRequest(res, 'Project name is required');
      }
      updates.name = updates.name.trim();
    }
    if (updates.description !== undefined && typeof updates.description !== 'string') {
      return badRequest(res, 'Description must be a string');
    }
    if (updates.members !== undefined) {
      if (!isProjectOwner(project, req.user._id)) {
        return forbidden(res, 'Only the project owner can change members');
      }
      const members = await validateMembers(updates.members, project.owner);
      if (members === null) return badRequest(res, 'Members must be active users');
      updates.members = members;
    }

    Object.assign(project, updates);
    await project.save();
    const populated = await populateProject(Project.findById(project._id));
    res.json({ success: true, project: populated });
  } catch (err) { next(err); }
};

const deleteProject = async (req, res, next) => {
  try {
    const project = await getAccessibleProject(req.params.id, req.user._id);
    if (!project) return notFound(res, 'Project not found');
    if (!isProjectOwner(project, req.user._id)) {
      return forbidden(res, 'Only the project owner can delete the project');
    }
    await Bug.updateMany(
      { project: project._id },
      { isDeleted: true, deletedAt: new Date() }
    );
    await Feature.updateMany({ project: project._id }, { isDeleted: true });
    await Module.updateMany({ project: project._id }, { isDeleted: true });
    project.isDeleted = true;
    await project.save();
    res.json({ success: true, message: 'Project and all its contents deleted' });
  } catch (err) { next(err); }
};

const addMember = async (req, res, next) => {
  try {
    const project = await getAccessibleProject(req.params.id, req.user._id);
    if (!project) return notFound(res, 'Project not found');
    if (!isProjectOwner(project, req.user._id)) {
      return forbidden(res, 'Only the project owner can add members');
    }
    const userId = req.body && req.body.userId;
    if (!isValidObjectId(String(userId || ''))) return badRequest(res, 'A valid userId is required');
    if (sameId(project.owner, userId)) return badRequest(res, 'The owner is already part of the project');
    const user = await User.findOne({ _id: userId, isActive: true });
    if (!user) return notFound(res, 'User not found');

    if (!(project.members || []).some((m) => sameId(m, userId))) {
      project.members.push(userId);
      await project.save();
    }
    const populated = await populateProject(Project.findById(project._id));
    res.json({ success: true, project: populated });
  } catch (err) { next(err); }
};

const removeMember = async (req, res, next) => {
  try {
    const project = await getAccessibleProject(req.params.id, req.user._id);
    if (!project) return notFound(res, 'Project not found');
    if (!isProjectOwner(project, req.user._id)) {
      return forbidden(res, 'Only the project owner can remove members');
    }
    const before = (project.members || []).length;
    project.members = (project.members || []).filter((m) => !sameId(m, req.params.userId));
    if (project.members.length === before) return notFound(res, 'Member not found');
    await project.save();
    const populated = await populateProject(Project.findById(project._id));
    res.json({ success: true, project: populated });
  } catch (err) { next(err); }
};

module.exports = {
  getProjects,
  createProject,
  getProject,
  updateProject,
  deleteProject,
  addMember,
  removeMember,
};
