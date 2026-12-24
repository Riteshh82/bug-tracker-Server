'use strict';

const Project = require('../models/Project');
const ProjectMember = require('../models/ProjectMember');
const AuditEvent = require('../models/AuditEvent');
const Module = require('../models/Module');
const Feature = require('../models/Feature');
const Bug = require('../models/Bug');
const User = require('../models/User');
const { pick, parsePagination, isValidObjectId, normalizeEmail } = require('../utils/helpers');
const {
  getProjectAccess,
  getUserProjectRoles,
  ensureMemberRecords,
  sameId,
  notFound,
  badRequest,
  forbidden,
} = require('../utils/access');
const {
  MEMBER_ROLES,
  LEGACY_MEMBER_ROLE,
  isMemberRole,
  hasPermission,
  getPermissions,
  canManageMember,
} = require('../utils/permissions');
const { recordAudit } = require('../utils/audit');

const populateProject = (query) =>
  query
    .populate('owner', 'name email avatar role')
    .populate('members', 'name email avatar role');

/** Plain project object with the caller's myRole + permissions attached. */
const presentProject = (project, role) => {
  const obj = typeof project.toObject === 'function' ? project.toObject() : { ...project };
  obj.myRole = role;
  obj.permissions = getPermissions(role);
  return obj;
};

/**
 * Normalize a members input: array of user ids or { userId|user|_id, role }
 * objects. Returns [{ userId, role }] deduped (owner excluded) or null.
 */
const normalizeMemberInput = (members, ownerId) => {
  if (!Array.isArray(members) || members.length > 100) return null;
  const byId = new Map();
  for (const entry of members) {
    const rawId =
      entry && typeof entry === 'object' ? entry.userId || entry.user || entry._id : entry;
    const userId = String(rawId || '');
    if (!isValidObjectId(userId)) return null;
    if (userId === String(ownerId)) continue;
    const role =
      entry && typeof entry === 'object' && entry.role !== undefined
        ? entry.role
        : LEGACY_MEMBER_ROLE;
    if (!isMemberRole(role)) return null;
    byId.set(userId, { userId, role });
  }
  return [...byId.values()];
};

const validateMemberUsers = async (entries) => {
  if (!entries.length) return true;
  const found = await User.countDocuments({
    _id: { $in: entries.map((e) => e.userId) },
    isActive: true,
  });
  return found === entries.length;
};

/** Upsert ProjectMember records for entries; keep members[] in sync. */
const syncMemberEntries = async (project, entries) => {
  if (!entries.length) return;
  await ProjectMember.bulkWrite(
    entries.map(({ userId, role }) => ({
      updateOne: {
        filter: { project: project._id, user: userId },
        update: {
          $set: { role },
          $setOnInsert: { project: project._id, user: userId, joinedAt: new Date() },
        },
        upsert: true,
      },
    })),
    { ordered: false }
  );
};

const publicUser = (user) =>
  user
    ? {
        _id: user._id,
        name: user.name,
        email: user.email,
        avatar: user.avatar || '',
        role: user.role,
      }
    : null;

/** Members list in the contract shape: owner first, then member records. */
const buildMembersList = async (project) => {
  const records = await ensureMemberRecords(project);
  const recordByUser = new Map(records.map((r) => [String(r.user), r]));
  const memberIds = [...new Set((project.members || []).map((m) => String(m._id || m)))].filter(
    (id) => id !== String(project.owner._id || project.owner)
  );
  // Include record-only users too (array sync is best-effort).
  for (const record of records) {
    const id = String(record.user);
    if (id !== String(project.owner._id || project.owner) && !memberIds.includes(id)) {
      memberIds.push(id);
    }
  }
  const users = await User.find({
    _id: { $in: [project.owner._id || project.owner, ...memberIds] },
  }).select('name email avatar role');
  const userById = new Map(users.map((u) => [String(u._id), u]));

  const members = [];
  const owner = userById.get(String(project.owner._id || project.owner));
  if (owner) {
    members.push({
      user: publicUser(owner),
      role: 'owner',
      isOwner: true,
      joinedAt: project.createdAt,
    });
  }
  for (const id of memberIds) {
    const user = userById.get(id);
    if (!user) continue;
    const record = recordByUser.get(id);
    members.push({
      user: publicUser(user),
      role: record ? record.role : LEGACY_MEMBER_ROLE,
      isOwner: false,
      joinedAt: record ? record.joinedAt : project.createdAt,
    });
  }
  return members;
};

const getProjects = async (req, res, next) => {
  try {
    const { page, limit } = parsePagination(req.query.page, req.query.limit, {
      defaultLimit: 100,
      maxLimit: 100,
    });
    const roles = await getUserProjectRoles(req.user._id);
    const filter = { _id: { $in: [...roles.keys()] }, isDeleted: false };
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
      projects: projects.map((p) => presentProject(p, roles.get(String(p._id)))),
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
    const entries = normalizeMemberInput(data.members || [], req.user._id);
    if (entries === null || !(await validateMemberUsers(entries))) {
      return badRequest(res, 'Members must be active users with a valid role');
    }

    const project = await Project.create({
      name: data.name.trim(),
      description: data.description || '',
      owner: req.user._id,
      members: entries.map((e) => e.userId),
    });
    await syncMemberEntries(project, entries);
    await recordAudit({
      project, actor: req.user, action: 'project.created',
      entityType: 'Project', entityId: project._id,
      metadata: { name: project.name },
    });
    for (const entry of entries) {
      await recordAudit({
        project, actor: req.user, action: 'member.added',
        entityType: 'ProjectMember', entityId: entry.userId,
        metadata: { userId: entry.userId, role: entry.role },
      });
    }
    const populated = await populateProject(Project.findById(project._id));
    res.status(201).json({ success: true, project: presentProject(populated, 'owner') });
  } catch (err) { next(err); }
};

const getProject = async (req, res, next) => {
  try {
    const access = await getProjectAccess(req.params.id, req.user._id);
    if (!access) return notFound(res, 'Project not found');
    const populated = await populateProject(Project.findById(access.project._id));
    res.json({ success: true, project: presentProject(populated, access.role) });
  } catch (err) { next(err); }
};

const updateProject = async (req, res, next) => {
  try {
    const access = await getProjectAccess(req.params.id, req.user._id);
    if (!access) return notFound(res, 'Project not found');
    const { project, role } = access;
    if (!hasPermission(role, 'project.update')) {
      return forbidden(res, 'Only the project owner or an admin can update the project');
    }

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

    let memberEntries = null;
    if (updates.members !== undefined) {
      if (!hasPermission(role, 'members.manage')) {
        return forbidden(res, 'Only the project owner or an admin can change members');
      }
      memberEntries = normalizeMemberInput(updates.members, project.owner);
      if (memberEntries === null || !(await validateMemberUsers(memberEntries))) {
        return badRequest(res, 'Members must be active users with a valid role');
      }
      updates.members = memberEntries.map((e) => e.userId);
    }

    const changedFields = Object.keys(updates).filter(
      (key) => String(project[key] ?? '') !== String(updates[key] ?? '')
    );
    Object.assign(project, updates);
    await project.save();

    if (memberEntries !== null) {
      const keep = new Set(memberEntries.map((e) => e.userId));
      const existing = await ProjectMember.find({ project: project._id });
      const removed = existing.filter((r) => !keep.has(String(r.user)));
      if (removed.length) {
        await ProjectMember.deleteMany({ _id: { $in: removed.map((r) => r._id) } });
        for (const record of removed) {
          await recordAudit({
            project, actor: req.user, action: 'member.removed',
            entityType: 'ProjectMember', entityId: record.user,
            metadata: { userId: String(record.user), role: record.role },
          });
        }
      }
      // Entries that explicitly carried a role update it; plain ids keep
      // their existing role (normalizeMemberInput defaults them, so only
      // upsert roles for new members or explicit role objects).
      const existingByUser = new Map(existing.map((r) => [String(r.user), r]));
      const rawById = new Map(
        (req.body.members || []).map((entry) => {
          const rawId =
            entry && typeof entry === 'object' ? entry.userId || entry.user || entry._id : entry;
          return [String(rawId || ''), entry];
        })
      );
      const toSync = memberEntries.filter(({ userId }) => {
        const raw = rawById.get(userId);
        return !existingByUser.has(userId) || (raw && typeof raw === 'object' && raw.role !== undefined);
      });
      await syncMemberEntries(project, toSync);
      for (const entry of toSync) {
        const before = existingByUser.get(entry.userId);
        await recordAudit({
          project, actor: req.user,
          action: before ? 'member.role_changed' : 'member.added',
          entityType: 'ProjectMember', entityId: entry.userId,
          metadata: { userId: entry.userId, role: entry.role, previousRole: before ? before.role : null },
        });
      }
    }

    await recordAudit({
      project, actor: req.user, action: 'project.updated',
      entityType: 'Project', entityId: project._id,
      metadata: { fields: changedFields },
    });
    const populated = await populateProject(Project.findById(project._id));
    res.json({ success: true, project: presentProject(populated, role) });
  } catch (err) { next(err); }
};

const deleteProject = async (req, res, next) => {
  try {
    const access = await getProjectAccess(req.params.id, req.user._id);
    if (!access) return notFound(res, 'Project not found');
    if (!hasPermission(access.role, 'project.delete')) {
      return forbidden(res, 'Only the project owner can delete the project');
    }
    const { project } = access;
    await Bug.updateMany(
      { project: project._id },
      { isDeleted: true, deletedAt: new Date() }
    );
    await Feature.updateMany({ project: project._id }, { isDeleted: true });
    await Module.updateMany({ project: project._id }, { isDeleted: true });
    project.isDeleted = true;
    await project.save();
    await recordAudit({
      project, actor: req.user, action: 'project.deleted',
      entityType: 'Project', entityId: project._id,
      metadata: { name: project.name },
    });
    res.json({ success: true, message: 'Project and all its contents deleted' });
  } catch (err) { next(err); }
};

// --- Members -----------------------------------------------------------------

const getMembers = async (req, res, next) => {
  try {
    const access = await getProjectAccess(req.params.id, req.user._id);
    if (!access) return notFound(res, 'Project not found');
    const members = await buildMembersList(access.project);
    res.json({
      success: true,
      myRole: access.role,
      permissions: access.permissions,
      members,
    });
  } catch (err) { next(err); }
};

const addMember = async (req, res, next) => {
  try {
    const access = await getProjectAccess(req.params.id, req.user._id);
    if (!access) return notFound(res, 'Project not found');
    const { project, role: actorRole } = access;
    if (!hasPermission(actorRole, 'members.manage')) {
      return forbidden(res, 'Only the project owner or an admin can manage members');
    }
    const body = req.body || {};
    const role = body.role === undefined ? LEGACY_MEMBER_ROLE : body.role;
    if (role === 'owner') {
      return actorRole === 'admin'
        ? forbidden(res, 'Admins cannot grant the owner role')
        : badRequest(res, 'The owner role is implicit and cannot be granted');
    }
    if (!isMemberRole(role)) {
      return badRequest(res, `Role must be one of: ${MEMBER_ROLES.join(', ')}`);
    }

    let user = null;
    if (body.userId !== undefined && body.userId !== null && body.userId !== '') {
      if (!isValidObjectId(String(body.userId))) return badRequest(res, 'A valid userId is required');
      user = await User.findOne({ _id: body.userId, isActive: true });
    } else if (typeof body.email === 'string' && body.email.trim()) {
      user = await User.findOne({ email: normalizeEmail(body.email), isActive: true });
    } else {
      return badRequest(res, 'A userId or email is required');
    }
    if (!user) return notFound(res, 'User not found');
    if (sameId(project.owner, user._id)) {
      return badRequest(res, 'The owner is already part of the project');
    }
    if (!canManageMember(actorRole, { newRole: role })) {
      return forbidden(res, 'You cannot grant that role');
    }

    const existing = await ProjectMember.findOne({ project: project._id, user: user._id });
    const wasMember =
      Boolean(existing) || (project.members || []).some((m) => sameId(m, user._id));
    const record = await ProjectMember.findOneAndUpdate(
      { project: project._id, user: user._id },
      {
        $set: { role },
        $setOnInsert: { project: project._id, user: user._id, joinedAt: new Date() },
      },
      { upsert: true, new: true }
    );
    if (!(project.members || []).some((m) => sameId(m, user._id))) {
      project.members.push(user._id);
      await project.save();
    }
    await recordAudit({
      project, actor: req.user,
      action: wasMember ? 'member.role_changed' : 'member.added',
      entityType: 'ProjectMember', entityId: user._id,
      metadata: { userId: String(user._id), role, previousRole: existing ? existing.role : null },
    });

    const member = {
      user: publicUser(user),
      role: record.role,
      isOwner: false,
      joinedAt: record.joinedAt,
    };
    const [members, populated] = await Promise.all([
      buildMembersList(project),
      populateProject(Project.findById(project._id)),
    ]);
    res.status(wasMember ? 200 : 201).json({
      success: true,
      member,
      members,
      myRole: actorRole,
      permissions: access.permissions,
      project: presentProject(populated, actorRole),
    });
  } catch (err) { next(err); }
};

const updateMemberRole = async (req, res, next) => {
  try {
    const access = await getProjectAccess(req.params.id, req.user._id);
    if (!access) return notFound(res, 'Project not found');
    const { project, role: actorRole } = access;
    if (!hasPermission(actorRole, 'members.manage')) {
      return forbidden(res, 'Only the project owner or an admin can manage members');
    }
    const role = req.body && req.body.role;
    if (role === 'owner') {
      return actorRole === 'admin'
        ? forbidden(res, 'Admins cannot grant the owner role')
        : badRequest(res, 'The owner role is implicit and cannot be granted');
    }
    if (!isMemberRole(role)) {
      return badRequest(res, `Role must be one of: ${MEMBER_ROLES.join(', ')}`);
    }
    if (!isValidObjectId(String(req.params.userId || ''))) {
      return notFound(res, 'Member not found');
    }
    if (sameId(project.owner, req.params.userId)) {
      return actorRole === 'admin'
        ? forbidden(res, 'Admins cannot modify the project owner')
        : badRequest(res, 'The owner role cannot be changed');
    }
    const inArray = (project.members || []).some((m) => sameId(m, req.params.userId));
    let record = await ProjectMember.findOne({ project: project._id, user: req.params.userId });
    if (!record && !inArray) return notFound(res, 'Member not found');
    const previousRole = record ? record.role : LEGACY_MEMBER_ROLE;
    record = await ProjectMember.findOneAndUpdate(
      { project: project._id, user: req.params.userId },
      {
        $set: { role },
        $setOnInsert: {
          project: project._id,
          user: req.params.userId,
          joinedAt: project.createdAt || new Date(),
        },
      },
      { upsert: true, new: true }
    );
    if (!inArray) {
      project.members.push(req.params.userId);
      await project.save();
    }
    await recordAudit({
      project, actor: req.user, action: 'member.role_changed',
      entityType: 'ProjectMember', entityId: req.params.userId,
      metadata: { userId: String(req.params.userId), role, previousRole },
    });
    const user = await User.findById(req.params.userId).select('name email avatar role');
    const members = await buildMembersList(project);
    res.json({
      success: true,
      member: { user: publicUser(user), role: record.role, isOwner: false, joinedAt: record.joinedAt },
      members,
      myRole: actorRole,
      permissions: access.permissions,
    });
  } catch (err) { next(err); }
};

const removeMember = async (req, res, next) => {
  try {
    const access = await getProjectAccess(req.params.id, req.user._id);
    if (!access) return notFound(res, 'Project not found');
    const { project, role: actorRole } = access;
    if (!hasPermission(actorRole, 'members.manage')) {
      return forbidden(res, 'Only the project owner or an admin can manage members');
    }
    if (sameId(project.owner, req.params.userId)) {
      return actorRole === 'admin'
        ? forbidden(res, 'Admins cannot remove the project owner')
        : badRequest(res, 'The owner cannot be removed from the project');
    }
    const record = isValidObjectId(String(req.params.userId || ''))
      ? await ProjectMember.findOne({ project: project._id, user: req.params.userId })
      : null;
    const before = (project.members || []).length;
    project.members = (project.members || []).filter((m) => !sameId(m, req.params.userId));
    if (!record && project.members.length === before) {
      return notFound(res, 'Member not found');
    }
    await project.save();
    if (record) await record.deleteOne();
    await recordAudit({
      project, actor: req.user, action: 'member.removed',
      entityType: 'ProjectMember', entityId: req.params.userId,
      metadata: { userId: String(req.params.userId), role: record ? record.role : LEGACY_MEMBER_ROLE },
    });
    const [members, populated] = await Promise.all([
      buildMembersList(project),
      populateProject(Project.findById(project._id)),
    ]);
    res.json({
      success: true,
      message: 'Member removed',
      members,
      myRole: actorRole,
      permissions: access.permissions,
      project: presentProject(populated, actorRole),
    });
  } catch (err) { next(err); }
};

// --- Audit -------------------------------------------------------------------

const getAudit = async (req, res, next) => {
  try {
    const access = await getProjectAccess(req.params.id, req.user._id);
    if (!access) return notFound(res, 'Project not found');
    if (!hasPermission(access.role, 'audit.view')) {
      return forbidden(res, 'Only the project owner or an admin can view the audit log');
    }
    const { page, limit } = parsePagination(req.query.page, req.query.limit, {
      defaultLimit: 50,
      maxLimit: 100,
    });
    const filter = { project: access.project._id };
    const [total, events] = await Promise.all([
      AuditEvent.countDocuments(filter),
      AuditEvent.find(filter)
        .populate('actor', 'name email avatar role')
        .sort({ createdAt: -1 })
        .skip((page - 1) * limit)
        .limit(limit),
    ]);
    res.json({ success: true, events, total, page, limit });
  } catch (err) { next(err); }
};

module.exports = {
  getProjects,
  createProject,
  getProject,
  updateProject,
  deleteProject,
  getMembers,
  addMember,
  updateMemberRole,
  removeMember,
  getAudit,
};
