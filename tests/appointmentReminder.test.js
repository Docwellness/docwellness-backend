// These tests use the original clinic: India time, open 10:00-18:00.
process.env.APPOINTMENT_TIMEZONE = 'Asia/Kolkata';
process.env.APPOINTMENT_CLOSE_MIN = '1080';

// Must be set before config/environment.js is first required (via testDb).
process.env.CRON_SECRET = 'test-cron-secret';

const { connectTestDb, disconnectTestDb, clearTestDb } = require('./helpers/testDb');

jest.mock('../utils/supabaseAuth');
jest.mock('../utils/push', () => ({ sendPushToTokens: jest.fn(), isEnabled: () => false }));

let request, app;
let runAppointmentReminderSweep;
let createPatient, createDietician, createDietPlanRequest;
let Appointment, Notification;

// 08:00 IST on Tuesday 2026-06-02; SLOT is 10:00 IST the same day.
const NOW = new Date('2026-06-02T02:30:00Z');
const SLOT = '2026-06-02T04:30:00.000Z';

beforeAll(async () => {
  await connectTestDb();
  request = require('supertest');
  app = require('../config/createApp')();
  ({ runAppointmentReminderSweep } = require('../controllers/internal/appointmentReminderController'));
  ({ createPatient, createDietician, createDietPlanRequest } = require('./helpers/factories'));
  ({ Appointment, Notification } = require('../models'));
});

afterEach(clearTestDb);
afterAll(disconnectTestDb);

async function seedAppointment(overrides = {}) {
  const patient = await createPatient();
  const dietician = await createDietician();
  await createDietPlanRequest(patient, dietician);
  const appointment = await Appointment.create({
    patientId: patient._id,
    dieticianId: dietician._id,
    startsAt: new Date(SLOT),
    status: 'confirmed',
    ...overrides,
  });
  return { patient, dietician, appointment };
}

const reminders = (user) => Notification.countDocuments({ userId: user._id, type: 'appointment' });

describe('runAppointmentReminderSweep', () => {
  test('sends one reminder to the patient and one to the dietician', async () => {
    const { patient, dietician, appointment } = await seedAppointment();

    const result = await runAppointmentReminderSweep({ now: NOW });

    expect(result).toEqual({ checked: 1, reminded: 1 });
    expect(await reminders(patient)).toBe(1);
    expect(await reminders(dietician)).toBe(1);
    expect((await Appointment.findById(appointment._id)).reminderSentAt).toEqual(NOW);
  });

  test('a second run the same day sends nothing', async () => {
    const { patient, dietician } = await seedAppointment();
    await runAppointmentReminderSweep({ now: NOW });

    const second = await runAppointmentReminderSweep({ now: new Date('2026-06-02T09:00:00Z') });

    expect(second).toEqual({ checked: 0, reminded: 0 });
    expect(await reminders(patient)).toBe(1);
    expect(await reminders(dietician)).toBe(1);
  });

  test('two runs at the same moment still send once (the claim wins)', async () => {
    const { patient } = await seedAppointment();

    await Promise.all([runAppointmentReminderSweep({ now: NOW }), runAppointmentReminderSweep({ now: NOW })]);

    expect(await reminders(patient)).toBe(1);
  });

  test.each([
    ['a requested appointment', { status: 'requested' }],
    ['a cancelled appointment', { status: 'cancelled', cancelledBy: 'patient' }],
    ['an appointment of the day before', { startsAt: new Date('2026-06-01T04:30:00Z') }],
    ['an appointment of the next day', { startsAt: new Date('2026-06-03T04:30:00Z') }],
    ['an appointment just after midnight IST the next day', { startsAt: new Date('2026-06-02T18:30:00Z') }],
  ])('skips %s', async (_label, overrides) => {
    const { patient, dietician } = await seedAppointment(overrides);

    const result = await runAppointmentReminderSweep({ now: NOW });

    expect(result.reminded).toBe(0);
    expect(await reminders(patient)).toBe(0);
    expect(await reminders(dietician)).toBe(0);
  });

  test('includes an appointment at 00:00 IST of the day (UTC 18:30 the evening before)', async () => {
    const { patient } = await seedAppointment({ startsAt: new Date('2026-06-01T18:30:00Z') });

    await runAppointmentReminderSweep({ now: NOW });

    expect(await reminders(patient)).toBe(1);
  });

  test('skips an appointment whose dietician is no longer the assigned one, and tells nobody', async () => {
    const { patient, dietician, appointment } = await seedAppointment();
    const newDietician = await createDietician();
    await createDietPlanRequest(patient, newDietician, { createdAt: new Date(Date.now() + 1000) });

    const result = await runAppointmentReminderSweep({ now: NOW });

    expect(result).toEqual({ checked: 1, reminded: 0 });
    expect(await reminders(patient)).toBe(0);
    expect(await reminders(dietician)).toBe(0);
    expect(await reminders(newDietician)).toBe(0);
    expect((await Appointment.findById(appointment._id)).reminderSentAt).toBeNull();
  });

  test('the reminder text carries no patient name', async () => {
    const { patient } = await seedAppointment();
    await runAppointmentReminderSweep({ now: NOW });

    const [note] = await Notification.find({ userId: patient._id }).lean();

    expect(`${note.title} ${note.message}`).not.toContain('Test Patient');
  });
});

describe('POST /api/internal/cron/appointment-reminders', () => {
  test('is rejected without the cron secret and with a wrong one', async () => {
    await seedAppointment();

    expect((await request(app).post('/api/internal/cron/appointment-reminders')).status).toBe(401);
    const wrong = await request(app)
      .post('/api/internal/cron/appointment-reminders')
      .set('x-cron-secret', 'nope');
    expect(wrong.status).toBe(401);
    expect(await Notification.countDocuments()).toBe(0);
  });

  test.each(['post', 'get'])('%s with the secret runs the sweep', async (method) => {
    const res = await request(app)[method]('/api/internal/cron/appointment-reminders').set('x-cron-secret', 'test-cron-secret');

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ success: true, data: { checked: 0, reminded: 0 } });
  });
});
