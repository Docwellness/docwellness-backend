/**
 * Appointment notifications: an in-app Notification, the realtime
 * `notification.new` socket event and a best-effort push. Each step has its
 * own try/catch, so one failing never blocks the others and a notification
 * problem never fails the booking action that triggered it (this never throws).
 *
 * The text is generic on purpose: no patient name, no health data, no time.
 */

const { Notification, User } = require('../models');
const { getChatIO } = require('../chat');
const { sendPushToTokens } = require('./push');

const DEEP_LINK = 'docwellness://appointments';

const MESSAGES = {
  requestedToDietician: {
    title: 'New appointment request',
    message: 'A patient has requested an appointment. Open the app to confirm it.',
  },
  confirmedToPatient: {
    title: 'Appointment confirmed',
    message: 'Your appointment has been confirmed.',
  },
  cancelledByPatient: {
    title: 'Appointment cancelled',
    message: 'An appointment was cancelled by the patient.',
  },
  cancelledByDietician: {
    title: 'Appointment cancelled',
    message: 'Your appointment was cancelled by your dietician.',
  },
  reminderToPatient: {
    title: 'Appointment today',
    message: 'You have an appointment today. Open the app to connect on WhatsApp.',
  },
  reminderToDietician: {
    title: 'Appointment today',
    message: 'You have an appointment today. Open the app to see it.',
  },
};

/**
 * @param {string|ObjectId} userId  who is notified
 * @param {keyof MESSAGES} event
 * @param {string|ObjectId} appointmentId
 */
async function notifyAppointment(userId, event, appointmentId) {
  const text = MESSAGES[event];
  if (!text) return;

  let notif = null;
  try {
    notif = await Notification.create({
      userId,
      title: text.title,
      message: text.message,
      type: 'appointment',
      data: { appointmentId: String(appointmentId), event },
    });
  } catch (err) {
    console.error('[appointment] notification create failed (non-fatal):', err.message);
  }

  try {
    const io = getChatIO();
    if (io && notif) {
      io.to(`user:${userId}`).emit('notification.new', {
        id: notif._id,
        title: notif.title,
        message: notif.message,
        type: notif.type,
        createdAt: notif.createdAt,
      });
    }
  } catch (err) {
    console.error('[appointment] socket emit failed (non-fatal):', err.message);
  }

  try {
    const user = await User.findById(userId).select('deviceTokens').lean();
    const tokens = (user?.deviceTokens || []).map((t) => t.token);
    await sendPushToTokens(
      tokens,
      {
        title: text.title,
        body: text.message,
        data: { deepLink: DEEP_LINK, appointmentId: String(appointmentId) },
      },
      (deadToken) => {
        User.updateOne({ _id: userId }, { $pull: { deviceTokens: { token: deadToken } } }).catch(() => {});
      }
    );
  } catch (err) {
    console.error('[appointment] push failed (non-fatal):', err.message);
  }
}

module.exports = { notifyAppointment, DEEP_LINK, MESSAGES };
