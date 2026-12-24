'use strict';

const Module = require('../models/Module');
const Feature = require('../models/Feature');
const Bug = require('../models/Bug');
const { pick, isValidObjectId } = require('../utils/helpers');
const { getProjectAccess, notFound, badRequest, forbidden } = require('../utils/access');
const { hasPermission } = require('../utils/permissions');
const { recordAudit } = require('../utils/audit');

const validNameData = (body) => {
  const data = pick(body, ['name', 'description']);
  if (data.name !== undefined) {
    if (typeof data.name !== 'string' || !data.name.trim()) return null;
    data.name = data.name.trim();
  }
  if (data.description !== undefined && typeof data.description !== 'string') return null;
  return data;
};

/** Load a module only when it belongs to the given project and is not deleted. */
const getModuleInProject = async (moduleId, projectId) => {
  if (!isValidObjectId(String(moduleId || ''))) return null;
  return Module.findOne({ _id: moduleId, project: projectId, isDeleted: false });
};

/** Load a module + its project and the caller's role, enforcing access. */
const getAccessibleModule = async (moduleId, userId) => {
  if (!isValidObjectId(String(moduleId || ''))) return null;
  const mod = await Module.findOne({ _id: moduleId, isDeleted: false });
  if (!mod) return null;
  const access = await getProjectAccess(mod.project, userId);
  return access
    ? { module: mod, project: access.project, role: access.role, permissions: access.permissions }
    : null;
};

// --- Modules (nested under a project) ---------------------------------------

const getModules = async (req, res, next) => {
  try {
    const access = await getProjectAccess(req.params.projectId, req.user._id);
    if (!access) return notFound(res, 'Project not found');
    const modules = await Module.find({ project: access.project._id, isDeleted: false }).sort({ createdAt: 1 });
    res.json({ success: true, modules });
  } catch (err) { next(err); }
};

const createModule = async (req, res, next) => {
  try {
    const access = await getProjectAccess(req.params.projectId, req.user._id);
    if (!access) return notFound(res, 'Project not found');
    if (!hasPermission(access.role, 'module.create')) {
      return forbidden(res, 'Viewers cannot create modules');
    }
    const data = validNameData(req.body);
    if (!data || !data.name) return badRequest(res, 'Module name is required');
    const mod = await Module.create({ ...data, project: access.project._id });
    await recordAudit({
      project: access.project, actor: req.user, action: 'module.created',
      entityType: 'Module', entityId: mod._id, metadata: { name: mod.name },
    });
    res.status(201).json({ success: true, module: mod });
  } catch (err) { next(err); }
};

const updateModule = async (req, res, next) => {
  try {
    const access = await getProjectAccess(req.params.projectId, req.user._id);
    if (!access) return notFound(res, 'Project not found');
    const mod = await getModuleInProject(req.params.id, access.project._id);
    if (!mod) return notFound(res, 'Module not found');
    if (!hasPermission(access.role, 'module.update')) {
      return forbidden(res, 'Viewers cannot update modules');
    }
    const data = validNameData(req.body);
    if (!data) return badRequest(res, 'A valid name is required');
    Object.assign(mod, data);
    await mod.save();
    await recordAudit({
      project: access.project, actor: req.user, action: 'module.updated',
      entityType: 'Module', entityId: mod._id, metadata: { name: mod.name, fields: Object.keys(data) },
    });
    res.json({ success: true, module: mod });
  } catch (err) { next(err); }
};

const deleteModule = async (req, res, next) => {
  try {
    const access = await getProjectAccess(req.params.projectId, req.user._id);
    if (!access) return notFound(res, 'Project not found');
    const mod = await getModuleInProject(req.params.id, access.project._id);
    if (!mod) return notFound(res, 'Module not found');
    if (!hasPermission(access.role, 'module.delete')) {
      return forbidden(res, 'Only the project owner or an admin can delete modules');
    }
    await Feature.updateMany({ module: mod._id }, { isDeleted: true });
    await Bug.updateMany({ module: mod._id }, { isDeleted: true, deletedAt: new Date() });
    mod.isDeleted = true;
    await mod.save();
    await recordAudit({
      project: access.project, actor: req.user, action: 'module.deleted',
      entityType: 'Module', entityId: mod._id, metadata: { name: mod.name },
    });
    res.json({ success: true, message: 'Module and all its contents deleted' });
  } catch (err) { next(err); }
};

// --- Features (nested under a module) ----------------------------------------

const getFeatures = async (req, res, next) => {
  try {
    const found = await getAccessibleModule(req.params.moduleId, req.user._id);
    if (!found) return notFound(res, 'Module not found');
    const features = await Feature.find({ module: found.module._id, isDeleted: false }).sort({ createdAt: 1 });
    res.json({ success: true, features });
  } catch (err) { next(err); }
};

const createFeature = async (req, res, next) => {
  try {
    const found = await getAccessibleModule(req.params.moduleId, req.user._id);
    if (!found) return notFound(res, 'Module not found');
    if (!hasPermission(found.role, 'feature.create')) {
      return forbidden(res, 'Viewers cannot create features');
    }
    const data = validNameData(req.body);
    if (!data || !data.name) return badRequest(res, 'Feature name is required');
    const feature = await Feature.create({
      ...data,
      module: found.module._id,
      project: found.module.project,
    });
    await recordAudit({
      project: found.project, actor: req.user, action: 'feature.created',
      entityType: 'Feature', entityId: feature._id,
      metadata: { name: feature.name, module: String(found.module._id) },
    });
    res.status(201).json({ success: true, feature });
  } catch (err) { next(err); }
};

/** Feature plus caller access, or null when inaccessible/missing (404). */
const getFeatureAccess = async (req) => {
  const found = await getAccessibleModule(req.params.moduleId, req.user._id);
  if (!found || !isValidObjectId(String(req.params.id || ''))) return null;
  const feature = await Feature.findOne({
    _id: req.params.id,
    module: found.module._id,
    isDeleted: false,
  });
  return feature ? { ...found, feature } : null;
};

const updateFeature = async (req, res, next) => {
  try {
    const found = await getFeatureAccess(req);
    if (!found) return notFound(res, 'Feature not found');
    if (!hasPermission(found.role, 'feature.update')) {
      return forbidden(res, 'Viewers cannot update features');
    }
    const data = validNameData(req.body);
    if (!data) return badRequest(res, 'A valid name is required');
    Object.assign(found.feature, data);
    await found.feature.save();
    await recordAudit({
      project: found.project, actor: req.user, action: 'feature.updated',
      entityType: 'Feature', entityId: found.feature._id,
      metadata: { name: found.feature.name, fields: Object.keys(data) },
    });
    res.json({ success: true, feature: found.feature });
  } catch (err) { next(err); }
};

const deleteFeature = async (req, res, next) => {
  try {
    const found = await getFeatureAccess(req);
    if (!found) return notFound(res, 'Feature not found');
    if (!hasPermission(found.role, 'feature.delete')) {
      return forbidden(res, 'Only the project owner or an admin can delete features');
    }
    await Bug.updateMany({ feature: found.feature._id }, { isDeleted: true, deletedAt: new Date() });
    found.feature.isDeleted = true;
    await found.feature.save();
    await recordAudit({
      project: found.project, actor: req.user, action: 'feature.deleted',
      entityType: 'Feature', entityId: found.feature._id, metadata: { name: found.feature.name },
    });
    res.json({ success: true, message: 'Feature and all its bugs deleted' });
  } catch (err) { next(err); }
};

module.exports = {
  getModules,
  createModule,
  updateModule,
  deleteModule,
  getFeatures,
  createFeature,
  updateFeature,
  deleteFeature,
};
