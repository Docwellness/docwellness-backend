const mongoose = require('mongoose');
const { connectTestDb, disconnectTestDb, clearTestDb } = require('./helpers/testDb');

jest.mock('../utils/push', () => ({ sendPushToTokens: jest.fn(), isEnabled: () => true }));
const mockEmit = jest.fn();
const mockTo = jest.fn(() => ({ emit: mockEmit }));
jest.mock('../chat', () => ({ getChatIO: jest.fn(() => ({ to: mockTo })) }));

const { sendPushToTokens } = require('../utils/push');
const { getChatIO } = require('../chat');

let notifyAppointment, MESSAGES;
let Notification, User;
let createPatient;

beforeAll(async () => {
  await connectTestDb();
  ({ notifyAppointment, MESSAGES } = require('../utils/appointmentNotify'));
  ({ Notification, User } = require('../models'));
  ({ createPatient } = require('./helpers/factories'));
});

beforeEach(() => {
  sendPushToTokens.mockReset();
  mockEmit.mockClear();
  mockTo.mockClear();
});

afterEach(clearTestDb);
afterAll(disconnectTestDb);

const appointmentId = new mongoose.Types.ObjectId();

describe('notifyAppointment', () => {
  test('stores an appointment notification, emits it on the socket and sends a push with the deep link', async () => {
    const user = await createPatient({ deviceTokens: [{ token: 'tok-1', platform: 'android' }] });

    await notifyAppointment(user._id, 'confirmedToPatient', appointmentId);

    const [stored] = await Notification.find({ userId: user._id }).lean();
    expect(stored).toMatchObject({ type: 'appointment', title: MESSAGES.confirmedToPatient.title });
    expect(stored.data.appointmentId).toBe(String(appointmentId));
    expect(mockTo).toHaveBeenCalledWith(`user:${user._id}`);
    expect(mockEmit).toHaveBeenCalledWith('notification.new', expect.objectContaining({ type: 'appointment' }));
    expect(sendPushToTokens).toHaveBeenCalledWith(
      ['tok-1'],
      expect.objectContaining({ data: expect.objectContaining({ deepLink: 'docwellness://appointments' }) }),
      expect.any(Function)
    );
  });

  test('a push failure does not throw and the in-app notification is still stored', async () => {
    const user = await createPatient();
    sendPushToTokens.mockRejectedValue(new Error('fcm down'));
    const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});

    try {
      await expect(notifyAppointment(user._id, 'requestedToDietician', appointmentId)).resolves.toBeUndefined();
    } finally {
      errorSpy.mockRestore();
    }

    expect(await Notification.countDocuments({ userId: user._id })).toBe(1);
  });

  test('a socket failure does not stop the push', async () => {
    const user = await createPatient();
    getChatIO.mockImplementationOnce(() => {
      throw new Error('no socket');
    });
    const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});

    try {
      await notifyAppointment(user._id, 'cancelledByPatient', appointmentId);
    } finally {
      errorSpy.mockRestore();
    }

    expect(sendPushToTokens).toHaveBeenCalledTimes(1);
  });

  test('a dead token is pulled from the user through the push callback', async () => {
    const user = await createPatient({
      deviceTokens: [
        { token: 'dead', platform: 'android' },
        { token: 'live', platform: 'android' },
      ],
    });
    sendPushToTokens.mockImplementation(async (_tokens, _payload, onDead) => onDead('dead'));

    await notifyAppointment(user._id, 'reminderToPatient', appointmentId);
    await new Promise((resolve) => setImmediate(resolve));

    const after = await User.findById(user._id).lean();
    expect(after.deviceTokens.map((t) => t.token)).toEqual(['live']);
  });

  test('the stored text has no patient name, for every event', async () => {
    const user = await createPatient({ profile: { fullName: 'Zelda Quill' } });

    for (const event of Object.keys(MESSAGES)) {
      await notifyAppointment(user._id, event, appointmentId);
    }

    const stored = await Notification.find({ userId: user._id }).lean();
    expect(stored).toHaveLength(Object.keys(MESSAGES).length);
    for (const n of stored) {
      expect(`${n.title} ${n.message}`).not.toMatch(/zelda|quill/i);
    }
  });

  test('an unknown event creates nothing', async () => {
    const user = await createPatient();

    await notifyAppointment(user._id, 'nope', appointmentId);

    expect(await Notification.countDocuments({ userId: user._id })).toBe(0);
    expect(sendPushToTokens).not.toHaveBeenCalled();
  });
});
