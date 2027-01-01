// These tests use the original clinic: India time, open 10:00-18:00.
process.env.APPOINTMENT_TIMEZONE = 'Asia/Kolkata';
process.env.APPOINTMENT_CLOSE_MIN = '1080';

const { connectTestDb, disconnectTestDb, clearTestDb } = require('./helpers/testDb');

jest.mock('../utils/supabaseAuth');
jest.mock('../utils/push', () => ({ sendPushToTokens: jest.fn(), isEnabled: () => false }));
const { registerTestToken, clearTestTokens } = require('../utils/supabaseAuth');

let request, app, rules;
let createPatient, createDietician, createDietPlanRequest;
let Appointment, Notification;

// Monday 2026-06-01 05:30 IST.
const NOW = new Date('2026-06-01T00:00:00Z');
const SLOT = '2026-06-02T04:30:00.000Z';
const LATER_SLOT = '2026-06-02T05:00:00.000Z';

beforeAll(async () => {
  await connectTestDb();
  request = require('supertest');
  app = require('../config/createApp')();
  rules = require('../utils/appointmentRules');
  ({ createPatient, createDietician, createDietPlanRequest } = require('./helpers/factories'));
  ({ Appointment, Notification } = require('../models'));
  await Appointment.init();
});

beforeEach(() => {
  jest.spyOn(rules, 'now').mockReturnValue(NOW);
});

afterEach(async () => {
  jest.restoreAllMocks();
  clearTestTokens();
  await clearTestDb();
});

afterAll(disconnectTestDb);

async function setupDietician(label) {
  const dietician = await createDietician();
  registerTestToken(`${label}-token`, dietician._id);
  return dietician;
}

async function assignedPatient(dietician, overrides = {}) {
  const patient = await createPatient(overrides);
  await createDietPlanRequest(patient, dietician);
  return patient;
}

const appointmentFor = (patient, dietician, startsAt = SLOT, overrides = {}) =>
  Appointment.create({
    patientId: patient._id,
    dieticianId: dietician._id,
    startsAt: new Date(startsAt),
    slotKey: Appointment.slotKeyFor(dietician._id, startsAt),
    ...overrides,
  });

const api = (method, path, token = 'dietician-token', prefix = '/api/dietician') =>
  request(app)[method](`${prefix}${path}`).set('Authorization', `Bearer ${token}`);

const notificationsFor = (user) => Notification.countDocuments({ userId: user._id, type: 'appointment' });

describe('GET /api/dietician/appointments', () => {
  test('lists own upcoming requested and confirmed appointments soonest first, with patient names only', async () => {
    const dietician = await setupDietician('dietician');
    const [p1, p2] = [
      await assignedPatient(dietician, { profile: { fullName: 'First Patient' } }),
      await assignedPatient(dietician, { profile: { fullName: 'Second Patient' } }),
    ];
    await appointmentFor(p2, dietician, LATER_SLOT, { status: 'confirmed' });
    await appointmentFor(p1, dietician, SLOT);

    const res = await api('get', '/appointments');

    expect(res.status).toBe(200);
    expect(res.body.data.map((a) => [a.patient.fullName, a.status])).toEqual([
      ['First Patient', 'requested'],
      ['Second Patient', 'confirmed'],
    ]);
    expect(Object.keys(res.body.data[0]).sort()).toEqual(
      ['cancelledBy', 'durationMin', 'id', 'patient', 'startsAt', 'status'].sort()
    );
    expect(Object.keys(res.body.data[0].patient).sort()).toEqual(['fullName', 'id']);
  });

  test('leaves out cancelled, expired, past and other dieticians appointments', async () => {
    const dietician = await setupDietician('dietician');
    const other = await setupDietician('other');
    const patient = await assignedPatient(dietician);
    const otherPatient = await assignedPatient(other);
    await appointmentFor(patient, dietician, SLOT, { status: 'cancelled', cancelledBy: 'patient', slotKey: undefined });
    await appointmentFor(patient, dietician, '2026-05-30T04:30:00.000Z'); // requested, already past
    await appointmentFor(patient, dietician, '2026-05-30T05:00:00.000Z', { status: 'confirmed' }); // past
    await appointmentFor(otherPatient, other, LATER_SLOT);

    const res = await api('get', '/appointments');

    expect(res.body.data).toEqual([]);
  });

  test("keeps today's confirmed appointment after it starts, but not a started requested one or an earlier day's", async () => {
    const dietician = await setupDietician('dietician');
    const [p1, p2, p3] = [
      await assignedPatient(dietician, { profile: { fullName: 'Today Confirmed' } }),
      await assignedPatient(dietician, { profile: { fullName: 'Today Requested' } }),
      await assignedPatient(dietician, { profile: { fullName: 'Yesterday Confirmed' } }),
    ];
    // NOW is 05:30 IST on 1 June; 04:30Z on 31 May is 10:00 IST on 31 May is yesterday, 18:30Z is 00:00 IST today.
    await appointmentFor(p1, dietician, '2026-05-31T19:00:00.000Z', { status: 'confirmed' });
    await appointmentFor(p2, dietician, '2026-05-31T19:30:00.000Z');
    await appointmentFor(p3, dietician, '2026-05-31T04:30:00.000Z', { status: 'confirmed' });

    const res = await api('get', '/appointments');

    expect(res.body.data.map((a) => [a.patient.fullName, a.status])).toEqual([['Today Confirmed', 'confirmed']]);
  });

  test('leaves out appointments of a patient no longer assigned to this dietician', async () => {
    const dietician = await setupDietician('dietician');
    const newer = await createDietician();
    const patient = await createPatient();
    await appointmentFor(patient, dietician); // no DietPlanRequest names `dietician` for this patient
    await createDietPlanRequest(patient, newer);

    const res = await api('get', '/appointments');

    expect(res.body.data).toEqual([]);
  });

  test('a patient token is refused', async () => {
    const patient = await createPatient();
    registerTestToken('patient-token', patient._id);

    expect((await api('get', '/appointments', 'patient-token')).status).toBe(403);
  });

  test('is served under /api/v1/dietician too', async () => {
    await setupDietician('dietician');

    const res = await api('get', '/appointments', 'dietician-token', '/api/v1/dietician');

    expect(res.status).toBe(200);
    expect(res.body.data).toEqual([]);
  });
});

describe('POST /api/dietician/appointments/:id/confirm', () => {
  test('confirms a request and notifies the patient once, even when confirmed twice', async () => {
    const dietician = await setupDietician('dietician');
    const patient = await assignedPatient(dietician);
    const appt = await appointmentFor(patient, dietician);

    const first = await api('post', `/appointments/${appt._id}/confirm`);
    const second = await api('post', `/appointments/${appt._id}/confirm`);

    expect(first.status).toBe(200);
    expect(first.body.data.status).toBe('confirmed');
    expect(second.status).toBe(200);
    expect((await Appointment.findById(appt._id)).confirmedAt).toEqual(NOW);
    expect(await notificationsFor(patient)).toBe(1);
  });

  test('a different dietician cannot confirm it and nothing changes', async () => {
    const dietician = await setupDietician('dietician');
    await setupDietician('intruder');
    const patient = await assignedPatient(dietician);
    const appt = await appointmentFor(patient, dietician);

    const res = await api('post', `/appointments/${appt._id}/confirm`, 'intruder-token');

    expect(res.status).toBe(404);
    expect((await Appointment.findById(appt._id)).status).toBe('requested');
    expect(await notificationsFor(patient)).toBe(0);
  });

  test('a dietician no longer assigned to the patient is refused', async () => {
    const dietician = await setupDietician('dietician');
    const newer = await createDietician();
    const patient = await createPatient();
    const appt = await appointmentFor(patient, dietician);
    await createDietPlanRequest(patient, newer);

    const res = await api('post', `/appointments/${appt._id}/confirm`);

    expect(res.status).toBe(403);
    expect((await Appointment.findById(appt._id)).status).toBe('requested');
  });

  test('refuses after the start time and for a cancelled appointment', async () => {
    const dietician = await setupDietician('dietician');
    const patient = await assignedPatient(dietician);
    const started = await appointmentFor(patient, dietician);
    const cancelled = await appointmentFor(patient, dietician, LATER_SLOT, {
      status: 'cancelled',
      cancelledBy: 'patient',
      slotKey: undefined,
    });
    jest.spyOn(rules, 'now').mockReturnValue(new Date('2026-06-02T04:30:00Z'));

    expect((await api('post', `/appointments/${started._id}/confirm`)).status).toBe(409);
    expect((await Appointment.findById(started._id)).status).toBe('requested');
    expect((await api('post', `/appointments/${cancelled._id}/confirm`)).status).toBe(409);
    expect((await Appointment.findById(cancelled._id)).status).toBe('cancelled');
  });

  test('an unknown or malformed id is 404 or 400', async () => {
    await setupDietician('dietician');

    expect((await api('post', '/appointments/64b000000000000000000000/confirm')).status).toBe(404);
    expect((await api('post', '/appointments/nope/confirm')).status).toBe(400);
  });

  test('is served under /api/v1/dietician too', async () => {
    const dietician = await setupDietician('dietician');
    const patient = await assignedPatient(dietician);
    const appt = await appointmentFor(patient, dietician);

    const res = await api('post', `/appointments/${appt._id}/confirm`, 'dietician-token', '/api/v1/dietician');

    expect(res.status).toBe(200);
    expect(res.body.data.status).toBe('confirmed');
  });
});

describe('POST /api/dietician/appointments/:id/cancel', () => {
  test('records the dietician as canceller, frees the slot and notifies the patient once', async () => {
    const dietician = await setupDietician('dietician');
    const patient = await assignedPatient(dietician);
    const appt = await appointmentFor(patient, dietician);

    const first = await api('post', `/appointments/${appt._id}/cancel`);
    const second = await api('post', `/appointments/${appt._id}/cancel`);

    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
    const stored = await Appointment.findById(appt._id).lean();
    expect(stored).toMatchObject({ status: 'cancelled', cancelledBy: 'dietician' });
    expect(stored.slotKey).toBeUndefined();
    expect(await notificationsFor(patient)).toBe(1);
    const another = await assignedPatient(dietician);
    await expect(appointmentFor(another, dietician)).resolves.toBeDefined();
  });

  test('cancels a confirmed appointment', async () => {
    const dietician = await setupDietician('dietician');
    const patient = await assignedPatient(dietician);
    const appt = await appointmentFor(patient, dietician, SLOT, { status: 'confirmed' });

    const res = await api('post', `/appointments/${appt._id}/cancel`);

    expect(res.body.data).toMatchObject({ status: 'cancelled', cancelledBy: 'dietician' });
  });

  test('a different dietician gets 404 and the appointment is unchanged', async () => {
    const dietician = await setupDietician('dietician');
    await setupDietician('intruder');
    const patient = await assignedPatient(dietician);
    const appt = await appointmentFor(patient, dietician);

    const res = await api('post', `/appointments/${appt._id}/cancel`, 'intruder-token');

    expect(res.status).toBe(404);
    expect((await Appointment.findById(appt._id)).status).toBe('requested');
  });

  test('refuses after the start time', async () => {
    const dietician = await setupDietician('dietician');
    const patient = await assignedPatient(dietician);
    const appt = await appointmentFor(patient, dietician, SLOT, { status: 'confirmed' });
    jest.spyOn(rules, 'now').mockReturnValue(new Date('2026-06-02T04:30:00Z'));

    const res = await api('post', `/appointments/${appt._id}/cancel`);

    expect(res.status).toBe(409);
    expect((await Appointment.findById(appt._id)).status).toBe('confirmed');
  });
});
