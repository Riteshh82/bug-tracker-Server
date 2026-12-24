const Bug = require('../models/Bug');
const Module = require('../models/Module');
const Feature = require('../models/Feature');
const { isPlainQueryValue, isValidObjectId } = require('../utils/helpers');
const { getUserProjectIds, sameId, badRequest, notFound } = require('../utils/access');

const getAnalytics = async (req, res, next) => {
  try {
    const { project, module, feature } = req.query;
    for (const [key, value] of Object.entries({ project, module, feature })) {
      if (!isPlainQueryValue(value)) return badRequest(res, `Invalid ${key} filter`);
      if (value && !isValidObjectId(value)) return badRequest(res, `Invalid ${key} filter`);
    }

    // Scope to projects the current user owns or is a member of. Optional
    // filters only ever narrow (intersect) this scope, never replace it.
    const userProjectIds = await getUserProjectIds(req.user._id);
    const baseMatch = { isDeleted: false, project: { $in: userProjectIds } };

    if (project) {
      // Explicit non-member project: uniform 404 (view is allowed for
      // every member role, including viewer).
      if (!userProjectIds.some((id) => sameId(id, project))) {
        return notFound(res, 'Project not found');
      }
      baseMatch.project = { $in: userProjectIds.filter((id) => sameId(id, project)) };
    }
    if (module) {
      const mod = await Module.findOne({
        _id: module,
        project: { $in: userProjectIds },
        isDeleted: false,
      }).select('_id');
      if (mod) baseMatch.module = mod._id;
      else baseMatch.project = { $in: [] };
    }
    if (feature) {
      const feat = await Feature.findOne({
        _id: feature,
        project: { $in: userProjectIds },
        isDeleted: false,
      }).select('_id');
      if (feat) baseMatch.feature = feat._id;
      else baseMatch.project = { $in: [] };
    }

    const now = new Date();
    const inSevenDays = new Date(now.getTime() + 7 * 24 * 60 * 60 * 1000);
    const openStatuses = { $nin: ['Verified', 'Closed'] };
    const [
      totalBugs, openBugs, closedBugs, resolvedBugs, reopenedBugs,
      fixedBugs, readyForRetestBugs, verifiedBugs,
      assignedBugs, unassignedBugs, overdueBugs, dueSoonBugs,
      byPriority, byStatus, byType, bySeverity,
    ] = await Promise.all([
      Bug.countDocuments(baseMatch),
      Bug.countDocuments({ ...baseMatch, status: 'Open' }),
      Bug.countDocuments({ ...baseMatch, status: 'Closed' }),
      Bug.countDocuments({ ...baseMatch, status: 'Resolved' }),
      Bug.countDocuments({ ...baseMatch, status: 'Reopened' }),
      Bug.countDocuments({ ...baseMatch, status: 'Fixed' }),
      Bug.countDocuments({ ...baseMatch, status: 'Ready for Retest' }),
      Bug.countDocuments({ ...baseMatch, status: 'Verified' }),
      Bug.countDocuments({ ...baseMatch, assignedTo: { $ne: null } }),
      Bug.countDocuments({ ...baseMatch, assignedTo: null }),
      Bug.countDocuments({ ...baseMatch, status: openStatuses, dueDate: { $ne: null, $lt: now } }),
      Bug.countDocuments({ ...baseMatch, status: openStatuses, dueDate: { $gte: now, $lte: inSevenDays } }),
      Bug.aggregate([{ $match: baseMatch }, { $group: { _id: '$priority', count: { $sum: 1 } } }]),
      Bug.aggregate([{ $match: baseMatch }, { $group: { _id: '$status', count: { $sum: 1 } } }]),
      Bug.aggregate([{ $match: baseMatch }, { $group: { _id: '$type', count: { $sum: 1 } } }]),
      Bug.aggregate([{ $match: baseMatch }, { $group: { _id: '$severity', count: { $sum: 1 } } }]),
    ]);

    const thirtyDaysAgo = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);
    const bugsOverTime = await Bug.aggregate([
      { $match: { ...baseMatch, createdAt: { $gte: thirtyDaysAgo } } },
      {
        $group: {
          _id: { $dateToString: { format: '%Y-%m-%d', date: '$createdAt' } },
          count: { $sum: 1 },
        },
      },
      { $sort: { _id: 1 } },
    ]);
    const topReporters = await Bug.aggregate([
      { $match: baseMatch },
      { $group: { _id: '$createdBy', count: { $sum: 1 } } },
      { $sort: { count: -1 } },
      { $limit: 5 },
      {
        $lookup: {
          from: 'users',
          localField: '_id',
          foreignField: '_id',
          as: 'user',
        },
      },
      { $unwind: { path: '$user', preserveNullAndEmptyArrays: false } },
      { $project: { name: '$user.name', avatar: '$user.avatar', count: 1 } },
    ]);

    res.json({
      success: true,
      stats: {
        totalBugs, openBugs, closedBugs, resolvedBugs, reopenedBugs,
        fixedBugs, readyForRetestBugs, verifiedBugs,
        assignedBugs, unassignedBugs, overdueBugs, dueSoonBugs,
      },
      byPriority,
      byStatus,
      byType,
      bySeverity,
      bugsOverTime,
      topReporters,
    });
  } catch (err) { next(err); }
};

module.exports = { getAnalytics };
