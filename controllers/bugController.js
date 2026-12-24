const fs = require('fs');
const path = require('path');
const mongoose = require('mongoose');
const XLSX = require('xlsx');
const Bug = require('../models/Bug');
const ActivityLog = require('../models/Activitylog.js');
const Module = require('../models/Module');
const Feature = require('../models/Feature');
const User = require('../models/User');
const { notify } = require('../utils/notify');
const {
  pick,
  escapeRegex,
  parsePagination,
  parseEnumList,
  isPlainQueryValue,
  isValidObjectId,
  transformScreenshots,
  sanitizeScreenshots,
  hasValidFileSignature,
} = require('../utils/helpers');
const {
  getProjectAccess,
  getUserProjectIds,
  getUserProjectRoles,
  isParticipantAsync,
  sameId,
  notFound,
  badRequest,
  forbidden,
} = require('../utils/access');
const { hasPermission, canDeleteBug } = require('../utils/permissions');
const {
  STATUSES, SEVERITIES, ENVIRONMENTS, PRIORITIES,
  validateTransition, canRoleSetStatus,
} = require('../utils/workflow');
const { normalizeBulkRequest } = require('../utils/bulk');
const { bugsToCsv } = require('../utils/csv');
const { recordAudit } = require('../utils/audit');

const TYPES = ['Bug', 'Suggestion', 'Improvement'];
const BUG_FIELDS = [
  'title', 'description', 'stepsToReproduce', 'expectedResult', 'actualResult',
  'priority', 'type', 'status', 'severity', 'environment', 'buildVersion',
  'dueDate', 'watchers', 'assignedTo', 'module', 'feature', 'tags',
];
const MAX_EXPORT_ROWS = 5000;
const MAX_IMPORT_ROWS = 500;

const populateBug = (query) =>
  query
    .populate('assignedTo', 'name email avatar')
    .populate('createdBy', 'name email avatar')
    .populate('project', 'name owner')
    .populate('module', 'name')
    .populate('feature', 'name')
    .populate('watchers', 'name email avatar');

/** Plain-object bug with screenshot URLs rewritten to signed expiring links. */
const presentBug = (bug) => {
  if (!bug) return bug;
  const obj = typeof bug.toObject === 'function' ? bug.toObject() : { ...bug };
  obj.screenshots = transformScreenshots(obj.screenshots, process.env.JWT_SECRET);
  return obj;
};

const cleanupFiles = async (files) => {
  await Promise.all(
    (files || []).map((f) => fs.promises.unlink(f.path).catch(() => {}))
  );
};

/** Load a bug only when the caller can access its project (else null/404). */
const getAccessibleBug = async (bugId, userId) => {
  if (!isValidObjectId(String(bugId || ''))) return null;
  const bug = await Bug.findById(bugId);
  if (!bug) return null;
  const access = await getProjectAccess(bug.project, userId);
  return access
    ? { bug, project: access.project, role: access.role, permissions: access.permissions }
    : null;
};

/** Best-effort notifications: failures never fail the main action. */
const notifyMany = async (req, recipientIds, data) => {
  const unique = [...new Set((recipientIds || []).filter(Boolean).map(String))].filter(
    (id) => !sameId(id, req.user._id)
  );
  for (const recipient of unique) {
    try {
      await notify(req, { ...data, recipient, sender: req.user._id });
    } catch (err) {
      console.error('Notification failed:', err.message);
    }
  }
};

const parseTags = (tags) => {
  let list = tags;
  if (typeof list === 'string') list = list.split(',');
  if (!Array.isArray(list)) return null;
  const cleaned = list.map((t) => String(t).trim()).filter(Boolean);
  if (cleaned.length > 20 || cleaned.some((t) => t.length > 50)) return null;
  return cleaned;
};

/**
 * Validate/normalize allowlisted bug fields against a project.
 * Returns { data } or { error }.
 */
const validateBugData = async (raw, project, { partial = false, existing = null } = {}) => {
  const data = pick(raw, BUG_FIELDS);

  for (const field of ['title', 'description', 'stepsToReproduce', 'expectedResult', 'actualResult']) {
    if (data[field] !== undefined && typeof data[field] !== 'string') {
      return { error: `${field} must be a string` };
    }
  }
  if (data.title !== undefined) data.title = data.title.trim();
  if (!partial && !data.title) return { error: 'Title is required' };
  if (partial && data.title !== undefined && !data.title) return { error: 'Title is required' };

  if (data.priority !== undefined && !PRIORITIES.includes(data.priority)) {
    return { error: 'Invalid priority' };
  }
  if (data.type !== undefined && !TYPES.includes(data.type)) return { error: 'Invalid type' };
  if (data.status !== undefined && !STATUSES.includes(data.status)) {
    return { error: 'Invalid status' };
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
  if (data.dueDate !== undefined) {
    if (data.dueDate === '' || data.dueDate === 'null') data.dueDate = null;
    if (data.dueDate !== null) {
      const parsed = new Date(data.dueDate);
      if (Number.isNaN(parsed.getTime())) return { error: 'Invalid dueDate' };
      data.dueDate = parsed;
    }
  }
  if (data.watchers !== undefined) {
    let watchers = data.watchers;
    if (typeof watchers === 'string') {
      // Multipart forms send watchers as JSON or a comma-separated list.
      try { watchers = JSON.parse(watchers); } catch { watchers = watchers.split(','); }
    }
    if (!Array.isArray(watchers) || watchers.length > 50) {
      return { error: 'Invalid watchers' };
    }
    const ids = [...new Set(watchers.map((w) => String(w && w._id ? w._id : w).trim()).filter(Boolean))];
    if (ids.some((id) => !isValidObjectId(id))) {
      return { error: 'Watchers must be project members' };
    }
    for (const id of ids) {
      if (!(await isParticipantAsync(project, id))) {
        return { error: 'Watchers must be project members' };
      }
    }
    if (ids.length) {
      const active = await User.countDocuments({ _id: { $in: ids }, isActive: true });
      if (active !== ids.length) return { error: 'Watchers must be active project members' };
    }
    data.watchers = ids;
  }
  if (data.tags !== undefined) {
    const tags = parseTags(data.tags);
    if (tags === null) return { error: 'Invalid tags' };
    data.tags = tags;
  }

  // Empty strings from multipart forms mean "none".
  for (const field of ['assignedTo', 'module', 'feature']) {
    if (data[field] === '' || data[field] === 'null') data[field] = null;
    if (data[field] != null && !isValidObjectId(String(data[field]))) {
      return { error: `Invalid ${field}` };
    }
  }

  if (data.assignedTo) {
    if (!(await isParticipantAsync(project, data.assignedTo))) {
      return { error: 'Assignee must be a project member' };
    }
    const assignee = await User.findOne({ _id: data.assignedTo, isActive: true }).select('_id');
    if (!assignee) return { error: 'Assignee must be an active project member' };
  }

  // Resolve module/feature and verify they belong to this project.
  let moduleId = data.module !== undefined ? data.module : existing?.module || null;
  let featureId = data.feature !== undefined ? data.feature : existing?.feature || null;

  if (featureId) {
    const feature = await Feature.findOne({ _id: featureId, project: project._id, isDeleted: false });
    if (!feature) return { error: 'Feature does not belong to this project' };
    if (data.module !== undefined && data.feature === undefined && !sameId(feature.module, moduleId)) {
      featureId = null; // module changed/cleared: drop the now-stale feature
    } else if (moduleId && !sameId(feature.module, moduleId)) {
      return { error: 'Feature does not belong to the selected module' };
    } else {
      moduleId = feature.module;
    }
  }
  if (!featureId && moduleId) {
    const mod = await Module.findOne({ _id: moduleId, project: project._id, isDeleted: false });
    if (!mod) return { error: 'Module does not belong to this project' };
  }
  // Only write module/feature back when the caller touched either one (or on create).
  if (!partial || data.module !== undefined || data.feature !== undefined) {
    data.module = moduleId || null;
    data.feature = featureId || null;
  }

  return { data };
};

// --- List --------------------------------------------------------------------

const getBugs = async (req, res, next) => {
  try {
    const q = req.query;
    for (const key of ['project', 'module', 'feature', 'priority', 'status', 'type',
      'severity', 'environment', 'assignedTo', 'search', 'tags', 'sortBy', 'sortDir', 'page', 'limit', 'isDeleted']) {
      if (!isPlainQueryValue(q[key])) return badRequest(res, `Invalid ${key} filter`);
    }
    if (q.isDeleted !== undefined && !['true', 'false'].includes(q.isDeleted)) {
      return badRequest(res, 'Invalid isDeleted filter');
    }
    for (const key of ['project', 'module', 'feature']) {
      if (q[key] && !isValidObjectId(q[key])) return badRequest(res, `Invalid ${key} filter`);
    }
    if (q.assignedTo && q.assignedTo !== 'unassigned' && !isValidObjectId(q.assignedTo)) {
      return badRequest(res, 'Invalid assignedTo filter');
    }

    const priorities = parseEnumList(q.priority, PRIORITIES);
    const statuses = parseEnumList(q.status, STATUSES);
    const types = parseEnumList(q.type, TYPES);
    const severities = parseEnumList(q.severity, SEVERITIES);
    const environments = parseEnumList(q.environment, ENVIRONMENTS);
    if (priorities === null || statuses === null || types === null ||
        severities === null || environments === null) {
      return badRequest(res, 'Invalid priority, status, type, severity or environment filter');
    }

    // Always scope to projects the caller owns or belongs to (incl. trash).
    const userProjectIds = await getUserProjectIds(req.user._id);
    const query = { isDeleted: q.isDeleted === 'true' };
    const oid = (v) => new mongoose.Types.ObjectId(v);
    if (q.project) {
      // Explicit project the caller does not belong to: uniform 404.
      const inScope = userProjectIds.some((id) => sameId(id, q.project));
      if (!inScope) return notFound(res, 'Project not found');
      query.project = oid(q.project);
    } else {
      query.project = { $in: userProjectIds };
    }
    if (q.module) query.module = oid(q.module);
    if (q.feature) query.feature = oid(q.feature);
    if (priorities.length) query.priority = { $in: priorities };
    if (statuses.length) query.status = { $in: statuses };
    if (types.length) query.type = { $in: types };
    if (severities.length) query.severity = { $in: severities };
    if (environments.length) query.environment = { $in: environments };
    if (q.assignedTo) query.assignedTo = q.assignedTo === 'unassigned' ? null : oid(q.assignedTo);
    if (q.tags) {
      const tagList = q.tags.split(',').map((t) => t.trim()).filter(Boolean).slice(0, 20);
      if (tagList.length) query.tags = { $in: tagList };
    }
    if (q.search) {
      const pattern = escapeRegex(q.search.slice(0, 200));
      query.$or = [
        { title: { $regex: pattern, $options: 'i' } },
        { description: { $regex: pattern, $options: 'i' } },
        { bugId: { $regex: pattern, $options: 'i' } },
      ];
    }

    const allowedSortFields = ['createdAt', 'priority', 'status', 'title', 'type', 'severity', 'dueDate', 'updatedAt'];
    const sortField = allowedSortFields.includes(q.sortBy) ? q.sortBy : 'createdAt';
    const sortOrder = q.sortDir === 'asc' ? 1 : -1;
    const { page, limit } = parsePagination(q.page, q.limit, {
      defaultLimit: 200,
      maxLimit: 500, // Kanban board loads a whole project at once
    });

    let total;
    let bugs;
    if (sortField === 'priority') {
      // Severity order (Blocker > High > Medium > Low), not alphabetical.
      const [result] = await Bug.aggregate([
        { $match: query },
        {
          $addFields: {
            _priorityWeight: {
              $switch: {
                branches: PRIORITIES.map((p, i) => ({
                  case: { $eq: ['$priority', p] },
                  then: i,
                })),
                default: PRIORITIES.length,
              },
            },
          },
        },
        { $sort: { _priorityWeight: sortOrder, createdAt: -1 } },
        {
          $facet: {
            data: [{ $skip: (page - 1) * limit }, { $limit: limit }, { $unset: '_priorityWeight' }],
            total: [{ $count: 'count' }],
          },
        },
      ]);
      total = result.total[0]?.count || 0;
      bugs = await Bug.populate(result.data, [
        { path: 'assignedTo', select: 'name email avatar' },
        { path: 'createdBy', select: 'name email avatar' },
        { path: 'project', select: 'name owner' },
        { path: 'module', select: 'name' },
        { path: 'feature', select: 'name' },
        { path: 'watchers', select: 'name email avatar' },
      ]);
    } else {
      total = await Bug.countDocuments(query);
      bugs = await populateBug(
        Bug.find(query).sort({ [sortField]: sortOrder }).skip((page - 1) * limit).limit(limit)
      );
    }

    res.json({
      success: true,
      total,
      page,
      limit,
      pages: Math.ceil(total / limit),
      bugs: bugs.map(presentBug),
    });
  } catch (err) { next(err); }
};

// --- Create / read / update / delete -----------------------------------------

const createBug = async (req, res, next) => {
  try {
    const projectId = req.body && req.body.project;
    if (!isValidObjectId(String(projectId || ''))) {
      await cleanupFiles(req.files);
      return badRequest(res, 'A valid project is required');
    }
    const access = await getProjectAccess(projectId, req.user._id);
    if (!access) {
      await cleanupFiles(req.files);
      return notFound(res, 'Project not found');
    }
    const { project, role } = access;
    if (!hasPermission(role, 'bug.create')) {
      await cleanupFiles(req.files);
      return forbidden(res, 'Viewers cannot create bugs');
    }

    // Verify uploaded files really are the image/PDF type they claim to be.
    for (const file of req.files || []) {
      const handle = await fs.promises.open(file.path, 'r');
      const buffer = Buffer.alloc(12);
      await handle.read(buffer, 0, 12, 0);
      await handle.close();
      if (!hasValidFileSignature(buffer, path.extname(file.filename))) {
        await cleanupFiles(req.files);
        return badRequest(res, 'Uploaded file content does not match its type');
      }
    }

    const { data, error } = await validateBugData(req.body, project);
    if (error) {
      await cleanupFiles(req.files);
      return badRequest(res, error);
    }
    if (data.status && !canRoleSetStatus(role, data.status)) {
      await cleanupFiles(req.files);
      return forbidden(res, `Role '${role}' cannot create a bug with status '${data.status}'`);
    }

    const screenshots = (req.files || []).map((f) => ({
      url: `/uploads/${f.filename}`,
      filename: f.originalname,
    }));

    let bug;
    try {
      bug = await Bug.create({
        ...data,
        project: project._id,
        createdBy: req.user._id,
        screenshots,
        tags: data.tags || [],
      });
    } catch (err) {
      await cleanupFiles(req.files); // no orphan uploads on failure
      throw err;
    }

    await ActivityLog.create({
      entity: 'Bug',
      entityId: bug._id,
      action: 'created',
      performedBy: req.user._id,
      metadata: { bugId: bug.bugId, title: bug.title },
    });
    await recordAudit({
      project, actor: req.user, action: 'bug.created',
      entityType: 'Bug', entityId: bug._id,
      metadata: { bugId: bug.bugId, title: bug.title, status: bug.status },
    });

    if (bug.assignedTo) {
      await notifyMany(req, [bug.assignedTo], {
        type: 'bug_assigned',
        message: `You have been assigned bug ${bug.bugId}: ${bug.title}`,
        entityType: 'Bug',
        entityId: bug._id,
      });
    }
    const watcherRecipients = (bug.watchers || []).filter(
      (watcher) => !sameId(watcher, bug.assignedTo)
    );
    if (watcherRecipients.length) {
      await notifyMany(req, watcherRecipients, {
        type: 'general',
        message: `Bug ${bug.bugId} created: ${bug.title}`,
        entityType: 'Bug',
        entityId: bug._id,
      });
    }

    const populated = await populateBug(Bug.findById(bug._id));
    res.status(201).json({ success: true, bug: presentBug(populated) });
  } catch (err) { next(err); }
};

const getBug = async (req, res, next) => {
  try {
    const found = await getAccessibleBug(req.params.id, req.user._id);
    if (!found) return notFound(res, 'Bug not found');
    const bug = await populateBug(Bug.findById(found.bug._id)).populate(
      'history.changedBy',
      'name avatar'
    );
    res.json({ success: true, bug: presentBug(bug) });
  } catch (err) { next(err); }
};

const TRACKED_FIELDS = [
  'status', 'priority', 'severity', 'environment', 'buildVersion', 'dueDate',
  'assignedTo', 'watchers', 'title', 'type',
];

const historyValue = (value) => {
  if (Array.isArray(value)) return value.map(String).sort().join(',');
  if (value instanceof Date) return value.toISOString();
  return String(value ?? '');
};

/** History entries for tracked fields whose value actually changed. */
const buildHistory = (bug, data, userId) =>
  TRACKED_FIELDS.filter(
    (field) => data[field] !== undefined && historyValue(bug[field]) !== historyValue(data[field])
  ).map((field) => ({
    field,
    oldValue: Array.isArray(bug[field]) ? bug[field].map(String) : bug[field],
    newValue: Array.isArray(data[field]) ? data[field].map(String) : data[field],
    changedBy: userId,
  }));

const updateBug = async (req, res, next) => {
  try {
    const found = await getAccessibleBug(req.params.id, req.user._id);
    if (!found) return notFound(res, 'Bug not found');
    const { bug, project, role } = found;
    if (!hasPermission(role, 'bug.update')) {
      return forbidden(res, 'Viewers cannot update bugs');
    }

    const { data, error } = await validateBugData(req.body, project, {
      partial: true,
      existing: bug,
    });
    if (error) return badRequest(res, error);

    if (data.status !== undefined && data.status !== bug.status) {
      const check = validateTransition(bug.status, data.status, role);
      if (!check.ok && check.reason === 'forbidden') return forbidden(res, check.message);
      if (!check.ok) {
        return res.status(400).json({
          success: false,
          message: check.message,
          allowedTransitions: check.allowed,
        });
      }
    }

    if (req.body.screenshots !== undefined) {
      const screenshots = sanitizeScreenshots(req.body.screenshots);
      if (screenshots === null) return badRequest(res, 'Invalid screenshots');
      data.screenshots = screenshots;
    }

    const historyEntries = buildHistory(bug, data, req.user._id);
    const previousStatus = bug.status;
    const previousAssignee = bug.assignedTo;
    Object.assign(bug, data);
    if (historyEntries.length) bug.history.push(...historyEntries);
    await bug.save();

    if (historyEntries.length) {
      await ActivityLog.create({
        entity: 'Bug',
        entityId: bug._id,
        action: 'updated',
        performedBy: req.user._id,
        metadata: { fields: historyEntries.map((h) => h.field).join(', ') },
      });
      await recordAudit({
        project, actor: req.user, action: 'bug.updated',
        entityType: 'Bug', entityId: bug._id,
        metadata: { bugId: bug.bugId, fields: historyEntries.map((h) => h.field) },
      });
    }
    const statusChanged = data.status && data.status !== previousStatus;
    const assigneeChanged =
      data.assignedTo !== undefined && !sameId(data.assignedTo, previousAssignee);
    if (statusChanged) {
      await recordAudit({
        project, actor: req.user, action: 'bug.status_changed',
        entityType: 'Bug', entityId: bug._id,
        metadata: { bugId: bug.bugId, from: previousStatus, to: data.status },
      });
      await notifyMany(req, [bug.createdBy, ...(bug.watchers || [])], {
        type: 'status_changed',
        message: `Bug ${bug.bugId} status changed to ${data.status}`,
        entityType: 'Bug',
        entityId: bug._id,
      });
    }
    if (assigneeChanged) {
      await recordAudit({
        project, actor: req.user, action: 'bug.assigned',
        entityType: 'Bug', entityId: bug._id,
        metadata: {
          bugId: bug.bugId,
          from: previousAssignee ? String(previousAssignee) : null,
          to: data.assignedTo ? String(data.assignedTo) : null,
        },
      });
      if (data.assignedTo) {
        await notifyMany(req, [data.assignedTo], {
          type: 'bug_assigned',
          message: `You have been assigned bug ${bug.bugId}: ${bug.title}`,
          entityType: 'Bug',
          entityId: bug._id,
        });
      }
      await notifyMany(req, bug.watchers || [], {
        type: 'general',
        message: `Bug ${bug.bugId} assignment changed`,
        entityType: 'Bug',
        entityId: bug._id,
      });
    }

    const updated = await populateBug(Bug.findById(bug._id));
    res.json({ success: true, bug: presentBug(updated) });
  } catch (err) { next(err); }
};

const deleteBug = async (req, res, next) => {
  try {
    const found = await getAccessibleBug(req.params.id, req.user._id);
    if (!found || found.bug.isDeleted) return notFound(res, 'Bug not found');
    if (!canDeleteBug(found.role, sameId(found.bug.createdBy, req.user._id))) {
      return forbidden(res, 'Only the project owner, an admin or the reporter can delete this bug');
    }
    found.bug.isDeleted = true;
    found.bug.deletedAt = new Date();
    await found.bug.save();
    await recordAudit({
      project: found.project, actor: req.user, action: 'bug.deleted',
      entityType: 'Bug', entityId: found.bug._id,
      metadata: { bugId: found.bug.bugId, title: found.bug.title },
    });
    res.json({ success: true, message: 'Bug moved to trash' });
  } catch (err) { next(err); }
};

/** Permanently delete a trashed bug. Owner/admin only; audit metadata kept. */
const permanentlyDeleteBug = async (req, res, next) => {
  try {
    const found = await getAccessibleBug(req.params.id, req.user._id);
    if (!found || !found.bug.isDeleted) return notFound(res, 'Bug not found in trash');
    if (!['owner', 'admin'].includes(found.role)) {
      return forbidden(res, 'Only the project owner or an admin can permanently delete a bug');
    }
    const { bugId, title } = found.bug;
    await Bug.deleteOne({ _id: found.bug._id });
    await recordAudit({
      project: found.project, actor: req.user, action: 'bug.permanently_deleted',
      entityType: 'Bug', entityId: found.bug._id,
      metadata: { bugId, title },
    });
    res.json({ success: true, message: 'Bug permanently deleted' });
  } catch (err) { next(err); }
};

const restoreBug = async (req, res, next) => {
  try {
    const found = await getAccessibleBug(req.params.id, req.user._id);
    if (!found || !found.bug.isDeleted) return notFound(res, 'Bug not found in trash');
    if (!canDeleteBug(found.role, sameId(found.bug.createdBy, req.user._id))) {
      return forbidden(res, 'Only the project owner, an admin or the reporter can restore this bug');
    }
    found.bug.isDeleted = false;
    found.bug.deletedAt = null;
    await found.bug.save();
    await recordAudit({
      project: found.project, actor: req.user, action: 'bug.restored',
      entityType: 'Bug', entityId: found.bug._id,
      metadata: { bugId: found.bug.bugId, title: found.bug.title },
    });
    res.json({ success: true, message: 'Bug restored' });
  } catch (err) { next(err); }
};

const getBugActivity = async (req, res, next) => {
  try {
    const found = await getAccessibleBug(req.params.id, req.user._id);
    if (!found) return notFound(res, 'Bug not found');
    const { page, limit } = parsePagination(req.query.page, req.query.limit, {
      defaultLimit: 100,
      maxLimit: 500,
    });
    const filter = { entityId: found.bug._id };
    const total = await ActivityLog.countDocuments(filter);
    const activity = await ActivityLog.find(filter)
      .populate('performedBy', 'name avatar')
      .sort({ createdAt: -1 })
      .skip((page - 1) * limit)
      .limit(limit);
    res.json({ success: true, total, page, limit, pages: Math.ceil(total / limit), activity });
  } catch (err) { next(err); }
};

// --- Bulk update / CSV export --------------------------------------------------

/**
 * PATCH /api/bugs/bulk { ids, updates }
 * Per-bug authorization + workflow checks: bugs the caller cannot touch
 * (non-member, viewer, invalid transition, non-participant assignee) land
 * in `failed` with a message instead of failing the whole request.
 */
const bulkUpdateBugs = async (req, res, next) => {
  try {
    const { ids, updates, error } = normalizeBulkRequest(req.body);
    if (error) return badRequest(res, error);

    let updated = 0;
    const failed = [];
    // Cache project access per project within this request.
    const accessCache = new Map();
    const accessFor = async (projectId) => {
      const key = String(projectId);
      if (!accessCache.has(key)) {
        accessCache.set(key, await getProjectAccess(projectId, req.user._id));
      }
      return accessCache.get(key);
    };

    for (const id of ids) {
      try {
        if (!isValidObjectId(id)) {
          failed.push({ id, message: 'Invalid bug id' });
          continue;
        }
        const bug = await Bug.findById(id);
        if (!bug || bug.isDeleted) {
          failed.push({ id, message: 'Bug not found' });
          continue;
        }
        const access = await accessFor(bug.project);
        if (!access) {
          failed.push({ id, message: 'Bug not found' });
          continue;
        }
        const { project, role } = access;
        if (!hasPermission(role, 'bug.bulkUpdate')) {
          failed.push({ id, message: 'Viewers cannot update bugs' });
          continue;
        }
        if (updates.status !== undefined && updates.status !== bug.status) {
          const check = validateTransition(bug.status, updates.status, role);
          if (!check.ok) {
            failed.push({ id, message: check.message });
            continue;
          }
        }
        if (updates.assignedTo) {
          if (!(await isParticipantAsync(project, updates.assignedTo))) {
            failed.push({ id, message: 'Assignee must be a project member' });
            continue;
          }
          const assignee = await User.findOne({ _id: updates.assignedTo, isActive: true }).select('_id');
          if (!assignee) {
            failed.push({ id, message: 'Assignee must be an active project member' });
            continue;
          }
        }

        const historyEntries = buildHistory(bug, updates, req.user._id);
        const previousStatus = bug.status;
        const previousAssignee = bug.assignedTo;
        Object.assign(bug, updates);
        if (historyEntries.length) bug.history.push(...historyEntries);
        await bug.save();
        updated += 1;

        await recordAudit({
          project, actor: req.user, action: 'bug.bulk_updated',
          entityType: 'Bug', entityId: bug._id,
          metadata: { bugId: bug.bugId, fields: Object.keys(updates) },
        });
        if (updates.status && updates.status !== previousStatus) {
          await recordAudit({
            project, actor: req.user, action: 'bug.status_changed',
            entityType: 'Bug', entityId: bug._id,
            metadata: { bugId: bug.bugId, from: previousStatus, to: updates.status, bulk: true },
          });
          await notifyMany(req, [bug.createdBy, ...(bug.watchers || [])], {
            type: 'status_changed',
            message: `Bug ${bug.bugId} status changed to ${updates.status}`,
            entityType: 'Bug',
            entityId: bug._id,
          });
        }
        if (updates.assignedTo !== undefined && !sameId(updates.assignedTo, previousAssignee)) {
          await recordAudit({
            project, actor: req.user, action: 'bug.assigned',
            entityType: 'Bug', entityId: bug._id,
            metadata: {
              bugId: bug.bugId,
              from: previousAssignee ? String(previousAssignee) : null,
              to: updates.assignedTo ? String(updates.assignedTo) : null,
              bulk: true,
            },
          });
          if (updates.assignedTo) {
            await notifyMany(req, [updates.assignedTo, ...(bug.watchers || [])], {
              type: 'bug_assigned',
              message: `Bug ${bug.bugId} assigned: ${bug.title}`,
              entityType: 'Bug',
              entityId: bug._id,
            });
          }
        }
      } catch (err) {
        failed.push({ id, message: err.message || 'Update failed' });
      }
    }

    res.json({ success: true, updated, failed });
  } catch (err) { next(err); }
};

/**
 * GET /api/bugs/export?project=&status=&priority=&severity=&assignedTo=&search=
 * CSV attachment, capped at 5000 rows, scoped to projects where the caller
 * is a non-viewer (viewers cannot export). An explicit non-member project
 * is a 404; an explicit viewer project is a 403.
 */
const exportBugs = async (req, res, next) => {
  try {
    const q = req.query;
    for (const key of ['project', 'status', 'priority', 'severity', 'assignedTo', 'search']) {
      if (!isPlainQueryValue(q[key])) return badRequest(res, `Invalid ${key} filter`);
    }
    if (q.project && !isValidObjectId(q.project)) return badRequest(res, 'Invalid project filter');
    if (q.assignedTo && q.assignedTo !== 'unassigned' && !isValidObjectId(q.assignedTo)) {
      return badRequest(res, 'Invalid assignedTo filter');
    }
    const statuses = parseEnumList(q.status, STATUSES);
    const priorities = parseEnumList(q.priority, PRIORITIES);
    const severities = parseEnumList(q.severity, SEVERITIES);
    if (statuses === null || priorities === null || severities === null) {
      return badRequest(res, 'Invalid status, priority or severity filter');
    }

    const roles = await getUserProjectRoles(req.user._id);
    let projectIds;
    if (q.project) {
      const role = roles.get(String(q.project));
      if (!role) return notFound(res, 'Project not found');
      if (!hasPermission(role, 'bug.export')) {
        return forbidden(res, 'Viewers cannot export bugs');
      }
      projectIds = [q.project];
    } else {
      projectIds = [...roles.entries()]
        .filter(([, role]) => hasPermission(role, 'bug.export'))
        .map(([projectId]) => projectId);
    }

    const query = { isDeleted: false, project: { $in: projectIds } };
    if (statuses.length) query.status = { $in: statuses };
    if (priorities.length) query.priority = { $in: priorities };
    if (severities.length) query.severity = { $in: severities };
    if (q.assignedTo) {
      query.assignedTo = q.assignedTo === 'unassigned' ? null : q.assignedTo;
    }
    if (q.search) {
      const pattern = escapeRegex(q.search.slice(0, 200));
      query.$or = [
        { title: { $regex: pattern, $options: 'i' } },
        { description: { $regex: pattern, $options: 'i' } },
        { bugId: { $regex: pattern, $options: 'i' } },
      ];
    }

    const bugs = await populateBug(
      Bug.find(query).sort({ createdAt: -1 }).limit(MAX_EXPORT_ROWS)
    );
    if (q.project) {
      await recordAudit({
        project: q.project, actor: req.user, action: 'bug.exported',
        entityType: 'Project', entityId: q.project,
        metadata: { rows: bugs.length },
      });
    }
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', 'attachment; filename="bugs-export.csv"');
    res.send(bugsToCsv(bugs.map((bug) => bug.toObject())));
  } catch (err) { next(err); }
};

// --- Excel template / import ---------------------------------------------------

const downloadTemplate = (req, res) => {
  const headers = [
    'Title', 'Description', 'Steps To Reproduce', 'Expected Result', 'Actual Result',
    'Priority', 'Type', 'Status', 'Severity', 'Environment', 'Build Version',
    'Due Date', 'Module Name', 'Feature Name', 'Tags', 'Date Created',
  ];
  const exampleRow = [
    'Login button not working', 'User cannot login with valid credentials',
    '1. Go to login page\n2. Enter credentials\n3. Click login',
    'User is logged in', 'Page shows error 500',
    'High', 'Bug', 'Open', 'Major', 'QA', '1.0.0', '', 'Authentication', 'Login Flow', 'critical, auth', '2024-01-15',
  ];
  const ws = XLSX.utils.aoa_to_sheet([headers, exampleRow]);
  ws['!cols'] = headers.map((h) => ({ wch: Math.max(h.length + 4, 18) }));
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, ws, 'Bugs');
  const buf = XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });
  res.setHeader('Content-Disposition', 'attachment; filename="bug-import-template.xlsx"');
  res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  res.send(buf);
};

// Import into one explicit project: projectId comes from the multipart body
// (or query string). A "Project Name" column, if present, is ignored so a
// sheet can never import into a different project than the one on screen.
const importBugs = async (req, res, next) => {
  try {
    if (!req.file) return badRequest(res, 'No file uploaded');
    const projectId = (req.body && req.body.projectId) || req.query.projectId;
    if (!isValidObjectId(String(projectId || ''))) {
      return badRequest(res, 'projectId is required');
    }
    const access = await getProjectAccess(projectId, req.user._id);
    if (!access) return notFound(res, 'Project not found');
    const { project, role } = access;
    if (!hasPermission(role, 'bug.import')) {
      return forbidden(res, 'Viewers cannot import bugs');
    }

    let rows;
    try {
      const wb = XLSX.read(req.file.buffer, { type: 'buffer', cellDates: true });
      const ws = wb.Sheets[wb.SheetNames[0]];
      rows = XLSX.utils.sheet_to_json(ws, { defval: '' });
    } catch {
      return badRequest(res, 'Could not read the Excel file');
    }
    if (!rows.length) return badRequest(res, 'Excel file is empty');
    if (rows.length > MAX_IMPORT_ROWS) {
      return badRequest(res, `Excel file has too many rows (max ${MAX_IMPORT_ROWS})`);
    }

    // Preload this project's modules/features once; exact (case-insensitive)
    // name matching, no regex built from spreadsheet text.
    const [modules, features] = await Promise.all([
      Module.find({ project: project._id, isDeleted: false }).select('_id name'),
      Feature.find({ project: project._id, isDeleted: false }).select('_id name module'),
    ]);
    const moduleByName = new Map(modules.map((m) => [m.name.trim().toLowerCase(), m]));
    const featureByName = new Map(features.map((f) => [f.name.trim().toLowerCase(), f]));

    const results = [];
    const errors = [];

    for (let i = 0; i < rows.length; i++) {
      const row = rows[i];
      const rowNum = i + 2; // row 1 is the header
      try {
        const title = String(row.Title || '').trim();
        if (!title) { errors.push({ row: rowNum, error: 'Title is required' }); continue; }

        let moduleId = null;
        const moduleName = String(row['Module Name'] || '').trim().toLowerCase();
        if (moduleName && moduleByName.has(moduleName)) {
          moduleId = moduleByName.get(moduleName)._id;
        }

        let featureId = null;
        const featureName = String(row['Feature Name'] || '').trim().toLowerCase();
        if (featureName && featureByName.has(featureName)) {
          const feature = featureByName.get(featureName);
          if (!moduleId || sameId(feature.module, moduleId)) {
            featureId = feature._id;
            moduleId = feature.module;
          }
        }

        let createdAt = new Date();
        const rawDate = row['Date Created'];
        if (rawDate) {
          const parsed = rawDate instanceof Date ? rawDate : new Date(rawDate);
          if (!Number.isNaN(parsed.getTime()) && parsed <= new Date()) createdAt = parsed;
        }

        const tags = parseTags(String(row.Tags || '')) || [];
        const status = STATUSES.includes(row.Status) ? row.Status : 'Open';
        if (!canRoleSetStatus(role, status)) {
          errors.push({ row: rowNum, error: `Role '${role}' cannot import a bug with status '${status}'` });
          continue;
        }
        let dueDate = null;
        const rawDueDate = row['Due Date'];
        if (rawDueDate) {
          const parsed = rawDueDate instanceof Date ? rawDueDate : new Date(rawDueDate);
          if (Number.isNaN(parsed.getTime())) {
            errors.push({ row: rowNum, error: 'Invalid Due Date' });
            continue;
          }
          dueDate = parsed;
        }

        // Bug.create runs full Mongoose validation and the atomic bugId counter.
        const bug = await Bug.create({
          title,
          description: String(row.Description || ''),
          stepsToReproduce: String(row['Steps To Reproduce'] || ''),
          expectedResult: String(row['Expected Result'] || ''),
          actualResult: String(row['Actual Result'] || ''),
          priority: PRIORITIES.includes(row.Priority) ? row.Priority : 'Medium',
          type: TYPES.includes(row.Type) ? row.Type : 'Bug',
          status,
          severity: SEVERITIES.includes(row.Severity) ? row.Severity : 'Major',
          environment: ENVIRONMENTS.includes(row.Environment) ? row.Environment : 'QA',
          buildVersion: String(row['Build Version'] || '').trim().slice(0, 100),
          dueDate,
          watchers: [],
          project: project._id,
          module: moduleId,
          feature: featureId,
          tags,
          createdBy: req.user._id,
          assignedTo: null,
          screenshots: [],
          createdAt,
          updatedAt: createdAt,
        });
        results.push({ row: rowNum, bugId: bug.bugId, title });
      } catch (rowErr) {
        errors.push({ row: rowNum, error: rowErr.message });
      }
    }

    await recordAudit({
      project, actor: req.user, action: 'bug.imported',
      entityType: 'Project', entityId: project._id,
      metadata: { imported: results.length, failed: errors.length },
    });

    res.json({
      success: true,
      imported: results.length,
      failed: errors.length,
      results,
      errors,
    });
  } catch (err) { next(err); }
};

module.exports = {
  getBugs,
  createBug,
  getBug,
  updateBug,
  deleteBug,
  restoreBug,
  permanentlyDeleteBug,
  getBugActivity,
  bulkUpdateBugs,
  exportBugs,
  importBugs,
  downloadTemplate,
  // Exported for reuse by comment access checks.
  getAccessibleBug,
};
