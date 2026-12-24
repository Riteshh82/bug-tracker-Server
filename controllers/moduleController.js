const Module = require('../models/Module');
const Feature = require('../models/Feature');
const Bug = require('../models/Bug');
const { pick, isValidObjectId } = require('../utils/helpers');
const { getAccessibleProject, notFound, badRequest } = require('../utils/access');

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

/** Load a module + its project, enforcing the caller's project access. */
const getAccessibleModule = async (moduleId, userId) => {
  if (!isValidObjectId(String(moduleId || ''))) return null;
  const mod = await Module.findOne({ _id: moduleId, isDeleted: false });
  if (!mod) return null;
  const project = await getAccessibleProject(mod.project, userId);
  return project ? { module: mod, project } : null;
};

// --- Modules (nested under a project) ---------------------------------------

const getModules = async (req, res, next) => {
  try {
    const project = await getAccessibleProject(req.params.projectId, req.user._id);
    if (!project) return notFound(res, 'Project not found');
    const modules = await Module.find({ project: project._id, isDeleted: false }).sort({ createdAt: 1 });
    res.json({ success: true, modules });
  } catch (err) { next(err); }
};

const createModule = async (req, res, next) => {
  try {
    const project = await getAccessibleProject(req.params.projectId, req.user._id);
    if (!project) return notFound(res, 'Project not found');
    const data = validNameData(req.body);
    if (!data || !data.name) return badRequest(res, 'Module name is required');
    const mod = await Module.create({ ...data, project: project._id });
    res.status(201).json({ success: true, module: mod });
  } catch (err) { next(err); }
};

const updateModule = async (req, res, next) => {
  try {
    const project = await getAccessibleProject(req.params.projectId, req.user._id);
    if (!project) return notFound(res, 'Project not found');
    const mod = await getModuleInProject(req.params.id, project._id);
    if (!mod) return notFound(res, 'Module not found');
    const data = validNameData(req.body);
    if (!data) return badRequest(res, 'A valid name is required');
    Object.assign(mod, data);
    await mod.save();
    res.json({ success: true, module: mod });
  } catch (err) { next(err); }
};

const deleteModule = async (req, res, next) => {
  try {
    const project = await getAccessibleProject(req.params.projectId, req.user._id);
    if (!project) return notFound(res, 'Project not found');
    const mod = await getModuleInProject(req.params.id, project._id);
    if (!mod) return notFound(res, 'Module not found');
    await Feature.updateMany({ module: mod._id }, { isDeleted: true });
    await Bug.updateMany({ module: mod._id }, { isDeleted: true, deletedAt: new Date() });
    mod.isDeleted = true;
    await mod.save();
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
    const data = validNameData(req.body);
    if (!data || !data.name) return badRequest(res, 'Feature name is required');
    const feature = await Feature.create({
      ...data,
      module: found.module._id,
      project: found.module.project,
    });
    res.status(201).json({ success: true, feature });
  } catch (err) { next(err); }
};

const getFeatureInModule = async (req) => {
  const found = await getAccessibleModule(req.params.moduleId, req.user._id);
  if (!found || !isValidObjectId(String(req.params.id || ''))) return null;
  return Feature.findOne({ _id: req.params.id, module: found.module._id, isDeleted: false });
};

const updateFeature = async (req, res, next) => {
  try {
    const feature = await getFeatureInModule(req);
    if (!feature) return notFound(res, 'Feature not found');
    const data = validNameData(req.body);
    if (!data) return badRequest(res, 'A valid name is required');
    Object.assign(feature, data);
    await feature.save();
    res.json({ success: true, feature });
  } catch (err) { next(err); }
};

const deleteFeature = async (req, res, next) => {
  try {
    const feature = await getFeatureInModule(req);
    if (!feature) return notFound(res, 'Feature not found');
    await Bug.updateMany({ feature: feature._id }, { isDeleted: true, deletedAt: new Date() });
    feature.isDeleted = true;
    await feature.save();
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
