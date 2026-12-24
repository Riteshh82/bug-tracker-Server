const Comment = require('../models/Comment');
const ActivityLog = require('../models/Activitylog.js');
const User = require('../models/User');
const { getAccessibleBug } = require('./bugController');
const { notify } = require('../utils/notify');
const { parsePagination, isValidObjectId } = require('../utils/helpers');
const { isParticipantAsync, sameId, notFound, badRequest, forbidden } = require('../utils/access');
const { hasPermission, canEditComment } = require('../utils/permissions');
const { recordAudit } = require('../utils/audit');

const validContent = (content) =>
  typeof content === 'string' && content.trim().length > 0 && content.length <= 5000;

const getComments = async (req, res, next) => {
  try {
    const found = await getAccessibleBug(req.params.bugId, req.user._id);
    if (!found) return notFound(res, 'Bug not found');
    const { page, limit } = parsePagination(req.query.page, req.query.limit, {
      defaultLimit: 500,
      maxLimit: 500,
    });
    const filter = { bug: found.bug._id };
    const total = await Comment.countDocuments(filter);
    const comments = await Comment.find(filter)
      .populate('author', 'name email avatar')
      .populate('mentions', 'name email')
      .sort({ createdAt: 1 })
      .skip((page - 1) * limit)
      .limit(limit);
    res.json({ success: true, total, page, limit, pages: Math.ceil(total / limit), comments });
  } catch (err) { next(err); }
};

const addComment = async (req, res, next) => {
  try {
    const found = await getAccessibleBug(req.params.bugId, req.user._id);
    if (!found || found.bug.isDeleted) return notFound(res, 'Bug not found');
    const { bug, project, role } = found;
    if (!hasPermission(role, 'comment.create')) {
      return forbidden(res, 'Viewers cannot comment');
    }

    if (!validContent(req.body.content)) {
      return badRequest(res, 'Comment content is required (max 5000 characters)');
    }

    // Mentions may only target active people on this project.
    let mentions = [];
    if (req.body.mentions !== undefined) {
      if (!Array.isArray(req.body.mentions) || req.body.mentions.length > 20) {
        return badRequest(res, 'Invalid mentions');
      }
      const ids = [...new Set(req.body.mentions.map((m) => String(m)))];
      if (ids.some((id) => !isValidObjectId(id))) {
        return badRequest(res, 'Mentions must be project members');
      }
      for (const id of ids) {
        if (!(await isParticipantAsync(project, id))) {
          return badRequest(res, 'Mentions must be project members');
        }
      }
      const active = await User.find({ _id: { $in: ids }, isActive: true }).select('_id');
      mentions = active.map((u) => u._id);
    }

    const comment = await Comment.create({
      bug: bug._id,
      author: req.user._id,
      content: req.body.content.trim(),
      mentions,
    });

    await recordAudit({
      project, actor: req.user, action: 'comment.created',
      entityType: 'Comment', entityId: comment._id,
      metadata: { bugId: bug.bugId },
    });
    await ActivityLog.create({
      entity: 'Comment',
      entityId: comment._id,
      action: 'comment_added',
      performedBy: req.user._id,
      metadata: { bugId: String(bug._id) },
    });

    for (const userId of mentions) {
      if (!sameId(userId, req.user._id)) {
        try {
          await notify(req, {
            recipient: userId,
            sender: req.user._id,
            type: 'mentioned',
            message: `${req.user.name} mentioned you in bug ${bug.bugId}`,
            entityType: 'Bug',
            entityId: bug._id,
          });
        } catch (err) {
          console.error('Notification failed:', err.message);
        }
      }
    }

    const populated = await Comment.findById(comment._id)
      .populate('author', 'name email avatar')
      .populate('mentions', 'name email');
    res.status(201).json({ success: true, comment: populated });
  } catch (err) { next(err); }
};

/**
 * Load a comment when the caller can access its bug. Returns
 * { comment, bug, project, role } or null (404: missing or non-member).
 * Edit/delete permission (author or owner/admin) is checked by callers so
 * a member without permission gets 403 rather than 404.
 */
const getAccessibleComment = async (req) => {
  if (!isValidObjectId(String(req.params.id || ''))) return null;
  const comment = await Comment.findById(req.params.id);
  if (!comment) return null;
  const found = await getAccessibleBug(comment.bug, req.user._id);
  return found ? { comment, ...found } : null;
};

const updateComment = async (req, res, next) => {
  try {
    if (!validContent(req.body.content)) {
      return badRequest(res, 'Comment content is required (max 5000 characters)');
    }
    const found = await getAccessibleComment(req);
    if (!found) return notFound(res, 'Comment not found');
    if (!canEditComment(found.role, sameId(found.comment.author, req.user._id))) {
      return forbidden(res, 'Only the comment author, project owner or an admin can edit this comment');
    }
    found.comment.content = req.body.content.trim();
    found.comment.isEdited = true;
    await found.comment.save();
    await recordAudit({
      project: found.project, actor: req.user, action: 'comment.updated',
      entityType: 'Comment', entityId: found.comment._id,
      metadata: { bugId: found.bug.bugId },
    });
    const populated = await Comment.findById(found.comment._id)
      .populate('author', 'name email avatar')
      .populate('mentions', 'name email');
    res.json({ success: true, comment: populated });
  } catch (err) { next(err); }
};

const deleteComment = async (req, res, next) => {
  try {
    const found = await getAccessibleComment(req);
    if (!found) return notFound(res, 'Comment not found');
    if (!canEditComment(found.role, sameId(found.comment.author, req.user._id))) {
      return forbidden(res, 'Only the comment author, project owner or an admin can delete this comment');
    }
    await found.comment.deleteOne();
    await recordAudit({
      project: found.project, actor: req.user, action: 'comment.deleted',
      entityType: 'Comment', entityId: found.comment._id,
      metadata: { bugId: found.bug.bugId },
    });
    res.json({ success: true, message: 'Comment deleted' });
  } catch (err) { next(err); }
};

module.exports = { getComments, addComment, updateComment, deleteComment };
