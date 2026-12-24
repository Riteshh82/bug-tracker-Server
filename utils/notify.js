const Notification = require('../models/Notification');

/**
 * Create a notification and push it in realtime to the recipient's private
 * socket room (user:<id>, joined server-side from the verified JWT).
 * Realtime delivery is best-effort; the stored notification is the record.
 */
const notify = async (req, data) => {
  const notification = await Notification.create(data);
  try {
    const io = req && req.app && req.app.get('io');
    if (io) {
      const populated = await Notification.findById(notification._id).populate(
        'sender',
        'name avatar'
      );
      io.to(`user:${data.recipient}`).emit('notification', populated || notification);
    }
  } catch (err) {
    console.error('Realtime notification emit failed:', err.message);
  }
  return notification;
};

module.exports = { notify };
