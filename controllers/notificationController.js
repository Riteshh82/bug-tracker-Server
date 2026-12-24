const Notification = require('../models/Notification');
const { parsePagination, isValidObjectId } = require('../utils/helpers');
const { notFound } = require('../utils/access');

const getNotifications = async (req, res, next) => {
  try {
    const { page, limit } = parsePagination(req.query.page, req.query.limit, {
      defaultLimit: 50,
      maxLimit: 100,
    });
    const filter = { recipient: req.user._id };
    const [total, notifications, unreadCount] = await Promise.all([
      Notification.countDocuments(filter),
      Notification.find(filter)
        .populate('sender', 'name avatar')
        .sort({ createdAt: -1 })
        .skip((page - 1) * limit)
        .limit(limit),
      Notification.countDocuments({ recipient: req.user._id, isRead: false }),
    ]);
    res.json({
      success: true,
      total,
      page,
      limit,
      pages: Math.ceil(total / limit),
      notifications,
      unreadCount,
    });
  } catch (err) { next(err); }
};

const markAllRead = async (req, res, next) => {
  try {
    await Notification.updateMany(
      { recipient: req.user._id, isRead: false },
      { isRead: true }
    );
    res.json({ success: true, message: 'All notifications marked as read' });
  } catch (err) { next(err); }
};

const markRead = async (req, res, next) => {
  try {
    if (!isValidObjectId(String(req.params.id || ''))) {
      return notFound(res, 'Notification not found');
    }
    // Scoped to the recipient: nobody can mark another user's notification read.
    const notification = await Notification.findOneAndUpdate(
      { _id: req.params.id, recipient: req.user._id },
      { isRead: true },
      { new: true }
    );
    if (!notification) return notFound(res, 'Notification not found');
    res.json({ success: true, notification });
  } catch (err) { next(err); }
};

module.exports = { getNotifications, markAllRead, markRead };
