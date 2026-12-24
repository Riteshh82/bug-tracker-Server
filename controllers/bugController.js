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
  getAccessibleProject,
  getUserProjectIds,
  isProjectParticipant,
  sameId,
  notFound,
  badRequest,
} = require('../utils/access');

const PRIORITIES = ['Blocker', 'High', 'Medium', 'Low'];
const TYPES = ['Bug', 'Suggestion', 'Improvement'];
const STATUSES = ['Open', 'Assigned', 'In Progress', 'Resolved', 'Closed', 'Reopened'];
const BUG_FIELDS = [
  'title', 'description', 'stepsToReproduce', 'expectedResult', 'actualResult',
  'priority', 'type', 'status', 'assignedTo', 'module', 'feature', 'tags',
];
const MAX_IMPORT_ROWS = 500;

const populateBug = (query) =>
  query
    .populate('assignedTo', 'name email avatar')
    .populate('createdBy', 'name email avatar')
    .populate('project', 'name')
    .populate('module', 'name')
    .populate('feature', 'name');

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

/** Load a bug only when the caller can access its project. */
const getAccessibleBug = async (bugId, userId) => {
  if (!isValidObjectId(String(bugId || ''))) return null;
  const bug = await Bug.findById(bugId);
  if (!bug) return null;
  const project = await getAccessibleProject(bug.project, userId);
  return project ? { bug, project } : null;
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
    if (!isProjectParticipant(project, data.assignedTo)) {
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
      'assignedTo', 'search', 'tags', 'sortBy', 'sortDir', 'page', 'limit', 'isDeleted']) {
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
    if (priorities === null || statuses === null || types === null) {
      return badRequest(res, 'Invalid priority, status or type filter');
    }

    // Always scope to projects the caller owns or belongs to (incl. trash).
    const userProjectIds = await getUserProjectIds(req.user._id);
    const query = { isDeleted: q.isDeleted === 'true' };
    const oid = (v) => new mongoose.Types.ObjectId(v);
    if (q.project) {
      const inScope = userProjectIds.some((id) => sameId(id, q.project));
      query.project = inScope ? oid(q.project) : { $in: [] };
    } else {
      query.project = { $in: userProjectIds };
    }
    if (q.module) query.module = oid(q.module);
    if (q.feature) query.feature = oid(q.feature);
    if (priorities.length) query.priority = { $in: priorities };
    if (statuses.length) query.status = { $in: statuses };
    if (types.length) query.type = { $in: types };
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

    const allowedSortFields = ['createdAt', 'priority', 'status', 'title', 'type', 'updatedAt'];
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
        { path: 'project', select: 'name' },
        { path: 'module', select: 'name' },
        { path: 'feature', select: 'name' },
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
    const project = await getAccessibleProject(projectId, req.user._id);
    if (!project) {
      await cleanupFiles(req.files);
      return notFound(res, 'Project not found');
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

    if (bug.assignedTo && !sameId(bug.assignedTo, req.user._id)) {
      await notify(req, {
        recipient: bug.assignedTo,
        sender: req.user._id,
        type: 'bug_assigned',
        message: `You have been assigned bug ${bug.bugId}: ${bug.title}`,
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

const updateBug = async (req, res, next) => {
  try {
    const found = await getAccessibleBug(req.params.id, req.user._id);
    if (!found) return notFound(res, 'Bug not found');
    const { bug, project } = found;

    const { data, error } = await validateBugData(req.body, project, {
      partial: true,
      existing: bug,
    });
    if (error) return badRequest(res, error);

    if (req.body.screenshots !== undefined) {
      const screenshots = sanitizeScreenshots(req.body.screenshots);
      if (screenshots === null) return badRequest(res, 'Invalid screenshots');
      data.screenshots = screenshots;
    }

    const trackedFields = ['status', 'priority', 'assignedTo', 'title', 'type'];
    const historyEntries = trackedFields
      .filter((field) => data[field] !== undefined && String(bug[field] ?? '') !== String(data[field] ?? ''))
      .map((field) => ({
        field,
        oldValue: bug[field],
        newValue: data[field],
        changedBy: req.user._id,
      }));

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
    }

    if (data.status && data.status !== previousStatus && !sameId(bug.createdBy, req.user._id)) {
      await notify(req, {
        recipient: bug.createdBy,
        sender: req.user._id,
        type: 'status_changed',
        message: `Bug ${bug.bugId} status changed to ${data.status}`,
        entityType: 'Bug',
        entityId: bug._id,
      });
    }
    if (
      data.assignedTo &&
      !sameId(data.assignedTo, previousAssignee) &&
      !sameId(data.assignedTo, req.user._id)
    ) {
      await notify(req, {
        recipient: data.assignedTo,
        sender: req.user._id,
        type: 'bug_assigned',
        message: `You have been assigned bug ${bug.bugId}: ${bug.title}`,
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
    found.bug.isDeleted = true;
    found.bug.deletedAt = new Date();
    await found.bug.save();
    res.json({ success: true, message: 'Bug moved to trash' });
  } catch (err) { next(err); }
};

const restoreBug = async (req, res, next) => {
  try {
    const found = await getAccessibleBug(req.params.id, req.user._id);
    if (!found || !found.bug.isDeleted) return notFound(res, 'Bug not found in trash');
    found.bug.isDeleted = false;
    found.bug.deletedAt = null;
    await found.bug.save();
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

// --- Excel template / import ---------------------------------------------------

const downloadTemplate = (req, res) => {
  const headers = [
    'Title', 'Description', 'Steps To Reproduce', 'Expected Result', 'Actual Result',
    'Priority', 'Type', 'Status', 'Module Name', 'Feature Name', 'Tags', 'Date Created',
  ];
  const exampleRow = [
    'Login button not working', 'User cannot login with valid credentials',
    '1. Go to login page\n2. Enter credentials\n3. Click login',
    'User is logged in', 'Page shows error 500',
    'High', 'Bug', 'Open', 'Authentication', 'Login Flow', 'critical, auth', '2024-01-15',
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
    const project = await getAccessibleProject(projectId, req.user._id);
    if (!project) return notFound(res, 'Project not found');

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

        // Bug.create runs full Mongoose validation and the atomic bugId counter.
        const bug = await Bug.create({
          title,
          description: String(row.Description || ''),
          stepsToReproduce: String(row['Steps To Reproduce'] || ''),
          expectedResult: String(row['Expected Result'] || ''),
          actualResult: String(row['Actual Result'] || ''),
          priority: PRIORITIES.includes(row.Priority) ? row.Priority : 'Medium',
          type: TYPES.includes(row.Type) ? row.Type : 'Bug',
          status: STATUSES.includes(row.Status) ? row.Status : 'Open',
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
  getBugActivity,
  importBugs,
  downloadTemplate,
  // Exported for reuse by comment access checks.
  getAccessibleBug,
};
