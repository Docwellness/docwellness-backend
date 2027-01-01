// These tests use the original clinic: India time, open 10:00-18:00.
process.env.APPOINTMENT_TIMEZONE = 'Asia/Kolkata';
process.env.APPOINTMENT_CLOSE_MIN = '1080';

const { connectTestDb, disconnectTestDb, clearTestDb } = require('./helpers/testDb');

jest.mock('../utils/supabaseAuth');
jest.mock('../utils/push', () => ({ sendPushToTokens: jest.fn(), isEnabled: () => false }));
const { registerTestToken, clearTestTokens } = require('../utils/supabaseAuth');
const { sendPushToTokens } = require('../utils/push');

let request, app, rules;
let createPatient, createDietician, createDietPlanRequest;
let Appointment, DietPlanRequest, Notification, User;

// Monday 2026-06-01 05:30 IST. SLOT is Tuesday 2026-06-02 10:00 IST.
const NOW = new Date('2026-06-01T00:00:00Z');
const SLOT = '2026-06-02T04:30:00.000Z';
const OTHER_SLOT = '2026-06-02T05:00:00.000Z';

beforeAll(async () => {
  await connectTestDb();
  request = require('supertest');
  app = require('../config/createApp')();
  rules = require('../utils/appointmentRules');
  ({ createPatient, createDietician, createDietPlanRequest } = require('./helpers/factories'));
  ({ Appointment, DietPlanRequest, Notification, User } = require('../models'));
  await Appointment.init();
});

beforeEach(() => {
  jest.spyOn(rules, 'now').mockReturnValue(NOW);
  sendPushToTokens.mockReset();
});

afterEach(async () => {
  jest.restoreAllMocks();
  clearTestTokens();
  await clearTestDb();
});

afterAll(disconnectTestDb);

const setClock = (iso) => rules.now.mockReturnValue(new Date(iso));

// A patient with an assigned dietician and a token named after `label`.
async function setupPatient(label, dietician, patientOverrides = {}) {
  const patient = await createPatient(patientOverrides);
  await createDietPlanRequest(patient, dietician);
  registerTestToken(`${label}-token`, patient._id);
  return patient;
}

async function setup(dieticianOverrides = {}) {
  const dietician = await createDietician(dieticianOverrides);
  registerTestToken('dietician-token', dietician._id);
  const patient = await setupPatient('patient', dietician);
  return { dietician, patient };
}

const api = (method, path, token, body, prefix = '/api/patient') => {
  const req = request(app)[method](`${prefix}${path}`).set('Authorization', `Bearer ${token}`);
  return body === undefined ? req : req.send(body);
};
const book = (startsAt, token = 'patient-token') => api('post', '/appointments', token, { startsAt });
const list = (token = 'patient-token') => api('get', '/appointments', token);

async function confirmedAppointment(patient, dietician, startsAt = SLOT) {
  return Appointment.create({
    patientId: patient._id,
    dieticianId: dietician._id,
    startsAt: new Date(startsAt),
    status: 'confirmed',
    slotKey: Appointment.slotKeyFor(dietician._id, startsAt),
  });
}

describe('POST /api/patient/appointments', () => {
  test('books with the dietician of the latest diet plan request, as requested', async () => {
    const older = await createDietician();
    const newer = await createDietician();
    const patient = await createPatient();
    await createDietPlanRequest(patient, older, { createdAt: new Date('2026-01-01T00:00:00Z') });
    await createDietPlanRequest(patient, newer, { createdAt: new Date('2026-03-01T00:00:00Z') });
    registerTestToken('patient-token', patient._id);

    const res = await book(SLOT);

    expect(res.status).toBe(201);
    expect(res.body.data).toMatchObject({ status: 'requested', connect: null });
    const stored = await Appointment.findOne({ patientId: patient._id });
    expect(String(stored.dieticianId)).toBe(String(newer._id));
    expect(stored.startsAt.toISOString()).toBe(SLOT);
  });

  test('accepts an unpaid first-time patient and leaves request, consent and consultation untouched', async () => {
    const { patient } = await setup();
    await User.updateOne({ _id: patient._id }, { $set: { 'status.patientConsented': false } });
    const userBefore = (await User.findById(patient._id).lean()).status;
    const requestBefore = await DietPlanRequest.findOne({ patient: patient._id }).lean();

    const res = await book(SLOT);
    expect(res.status).toBe(201);
    const cancelled = await api('post', `/appointments/${res.body.data.id}/cancel`, 'patient-token');
    expect(cancelled.status).toBe(200);

    expect((await User.findById(patient._id).lean()).status).toEqual(userBefore);
    expect(await DietPlanRequest.findOne({ patient: patient._id }).lean()).toEqual(requestBefore);
  });

  test('a patient with no diet plan request is refused and nothing is created', async () => {
    const patient = await createPatient();
    registerTestToken('patient-token', patient._id);

    const res = await book(SLOT);

    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe('NO_ASSIGNED_DIETICIAN');
    expect(await Appointment.countDocuments()).toBe(0);
  });

  test.each([
    ['a Sunday', '2026-06-07T04:30:00.000Z'],
    ['18:00 IST', '2026-06-02T12:30:00.000Z'],
    ['09:30 IST', '2026-06-02T04:00:00.000Z'],
    ['10:15 IST', '2026-06-02T04:45:00.000Z'],
    ['more than 14 days ahead', '2026-06-16T04:30:00.000Z'],
  ])('refuses %s', async (_label, startsAt) => {
    await setup();

    const res = await book(startsAt);

    expect(res.status).toBe(400);
    expect(await Appointment.countDocuments()).toBe(0);
  });

  test('refuses a slot less than 2 hours away', async () => {
    await setup();
    setClock('2026-06-02T03:00:00Z'); // 08:30 IST, slot is 10:00 IST

    const res = await book(SLOT);

    expect(res.status).toBe(400);
    expect(await Appointment.countDocuments()).toBe(0);
  });

  test.each([
    ['no time zone', '2026-06-02T10:00:00'],
    ['a number', 1780000000000],
    ['nothing', undefined],
    ['garbage', 'tomorrow Z'],
  ])('refuses startsAt with %s', async (_label, startsAt) => {
    await setup();

    const res = await book(startsAt);

    expect(res.status).toBe(400);
  });

  test('a second request while one is active is refused, and allowed after cancelling', async () => {
    await setup();
    const first = await book(SLOT);
    expect(first.status).toBe(201);

    const second = await book(OTHER_SLOT);
    expect(second.status).toBe(409);
    expect(second.body.error.code).toBe('ALREADY_HAS_APPOINTMENT');

    await api('post', `/appointments/${first.body.data.id}/cancel`, 'patient-token');
    expect((await book(OTHER_SLOT)).status).toBe(201);
  });

  test('two patients requesting the same slot at the same moment: exactly one wins', async () => {
    const { dietician } = await setup();
    await setupPatient('second', dietician);

    const results = await Promise.all([book(SLOT, 'patient-token'), book(SLOT, 'second-token')]);

    expect(results.map((r) => r.status).sort()).toEqual([201, 409]);
    expect(results.find((r) => r.status === 409).body.error.code).toBe('SLOT_TAKEN');
    expect(await Appointment.countDocuments({ status: 'requested' })).toBe(1);
  });

  test('a cancelled slot is free again for another patient', async () => {
    const { dietician } = await setup();
    await setupPatient('second', dietician);
    const first = await book(SLOT);
    await api('post', `/appointments/${first.body.data.id}/cancel`, 'patient-token');

    expect((await book(SLOT, 'second-token')).status).toBe(201);
  });

  test('notifies the dietician with generic text and still succeeds when the push fails', async () => {
    const { dietician } = await setup();
    sendPushToTokens.mockRejectedValue(new Error('fcm down'));
    const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});

    const res = await book(SLOT);

    expect(res.status).toBe(201);
    const [note] = await Notification.find({ userId: dietician._id, type: 'appointment' }).lean();
    expect(note).toBeDefined();
    expect(`${note.title} ${note.message}`).not.toContain('Test Patient');
    errorSpy.mockRestore();
  });

  test('a dietician token cannot use the patient route', async () => {
    await setup();

    const res = await book(SLOT, 'dietician-token');

    expect(res.status).toBe(403);
  });
});

describe('POST /api/patient/appointments/:id/cancel', () => {
  test('cancels, records the patient, frees the slot and notifies the dietician once', async () => {
    const { dietician, patient } = await setup();
    const { body } = await book(SLOT);
    await Notification.deleteMany({});

    const first = await api('post', `/appointments/${body.data.id}/cancel`, 'patient-token');
    const repeat = await api('post', `/appointments/${body.data.id}/cancel`, 'patient-token');

    expect(first.status).toBe(200);
    expect(first.body.data.status).toBe('cancelled');
    expect(repeat.status).toBe(200);
    const stored = await Appointment.findById(body.data.id).lean();
    expect(stored).toMatchObject({ status: 'cancelled', cancelledBy: 'patient' });
    expect(stored.slotKey).toBeUndefined();
    expect(String(stored.patientId)).toBe(String(patient._id));
    expect(await Notification.countDocuments({ userId: dietician._id, type: 'appointment' })).toBe(1);
  });

  test("another patient's appointment answers 404 and stays unchanged", async () => {
    const { dietician } = await setup();
    await setupPatient('intruder', dietician);
    const { body } = await book(SLOT);

    const res = await api('post', `/appointments/${body.data.id}/cancel`, 'intruder-token');

    expect(res.status).toBe(404);
    expect((await Appointment.findById(body.data.id)).status).toBe('requested');
  });

  test('refuses once the appointment has started', async () => {
    const { patient, dietician } = await setup();
    const appt = await confirmedAppointment(patient, dietician);
    setClock('2026-06-02T04:30:00Z');

    const res = await api('post', `/appointments/${appt._id}/cancel`, 'patient-token');

    expect(res.status).toBe(409);
    expect((await Appointment.findById(appt._id)).status).toBe('confirmed');
  });

  test('an invalid id is a 400', async () => {
    await setup();

    expect((await api('post', '/appointments/not-an-id/cancel', 'patient-token')).status).toBe(400);
  });
});

describe('GET /api/patient/appointments', () => {
  test('reports whether the patient can book, with the dietician name and hours', async () => {
    await setup();

    const res = await list();

    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({
      canBook: true,
      dietician: { name: 'Test Dietician' },
      appointments: [],
    });
    expect(res.body.data.hours.slotMin).toBe(30);
  });

  test('a patient with no assigned dietician cannot book', async () => {
    const patient = await createPatient();
    registerTestToken('patient-token', patient._id);

    const res = await list();

    expect(res.body.data).toMatchObject({ canBook: false, reason: 'no_assigned_dietician', dietician: null });
  });

  test('cannot book while an appointment is active, and lists only own appointments', async () => {
    const { dietician } = await setup();
    await setupPatient('second', dietician);
    await book(SLOT, 'second-token');
    await book(OTHER_SLOT);

    const res = await list();

    expect(res.body.data).toMatchObject({ canBook: false, reason: 'has_active_appointment' });
    expect(res.body.data.appointments).toHaveLength(1);
    expect(res.body.data.appointments[0].startsAt).toBe(OTHER_SLOT);
  });

  test('an unconfirmed request whose time has passed reads expired and does not block booking', async () => {
    const { patient, dietician } = await setup();
    await Appointment.create({
      patientId: patient._id,
      dieticianId: dietician._id,
      startsAt: new Date(SLOT),
      slotKey: Appointment.slotKeyFor(dietician._id, SLOT),
    });
    setClock('2026-06-02T04:31:00Z');

    const res = await list();

    expect(res.body.data.canBook).toBe(true);
    expect(res.body.data.appointments.map((a) => a.status)).toEqual(['expired']);
  });

  test('is served under /api/v1/patient too', async () => {
    await setup();

    const res = await api('get', '/appointments', 'patient-token', undefined, '/api/v1/patient');

    expect(res.status).toBe(200);
    expect(res.body.data.canBook).toBe(true);
  });
});

describe('the WhatsApp connect link', () => {
  async function connectAt(iso) {
    setClock(iso);
    const res = await list();
    return res.body.data.appointments[0]?.connect ?? null;
  }

  test.each([
    ['the day before, 23:59:59 IST', '2026-06-01T18:29:59.000Z', false],
    ['00:00 IST on the day', '2026-06-01T18:30:00.000Z', true],
    ['midday on the day', '2026-06-02T06:00:00.000Z', true],
    ['after the appointment started, same day', '2026-06-02T10:00:00.000Z', true],
    ['23:59:59 IST on the day', '2026-06-02T18:29:59.000Z', true],
    ['00:00 IST the next day', '2026-06-02T18:30:00.000Z', false],
  ])('confirmed appointment, %s', async (_label, now, present) => {
    const { patient, dietician } = await setup();
    await confirmedAppointment(patient, dietician);

    const connect = await connectAt(now);

    if (present) expect(connect.whatsappUrl).toMatch(/^https:\/\/wa\.me\/\d+\?text=/);
    else expect(connect).toBeNull();
  });

  test('is absent for a requested and for a cancelled appointment on its day', async () => {
    const { patient, dietician } = await setup();
    const appt = await Appointment.create({
      patientId: patient._id,
      dieticianId: dietician._id,
      startsAt: new Date('2026-06-02T08:00:00Z'),
      status: 'requested',
    });
    expect(await connectAt('2026-06-02T04:00:00Z')).toBeNull();

    await Appointment.updateOne({ _id: appt._id }, { $set: { status: 'cancelled', cancelledBy: 'dietician' } });
    expect(await connectAt('2026-06-02T04:00:00Z')).toBeNull();
  });

  test("opens a chat with the dietician's own number, normalised, and never shows it elsewhere", async () => {
    const { patient, dietician } = await setup({ profile: { fullName: 'Test Dietician', whatsappNumber: '9876543210' } });
    await confirmedAppointment(patient, dietician);
    setClock('2026-06-02T06:00:00Z');

    const res = await list();

    const { connect, ...rest } = res.body.data.appointments[0];
    expect(connect.whatsappUrl).toContain('https://wa.me/919876543210');
    expect(JSON.stringify({ ...res.body.data, appointments: [rest] })).not.toContain('9876543210');
  });

  test('falls back to the clinic number when the dietician has none or an unusable one', async () => {
    const { patient, dietician } = await setup();
    await confirmedAppointment(patient, dietician);

    expect((await connectAt('2026-06-02T06:00:00Z')).whatsappUrl).toContain('https://wa.me/4915737226286');

    await User.updateOne({ _id: dietician._id }, { $set: { 'profile.whatsappNumber': '123' } });
    expect((await connectAt('2026-06-02T06:00:00Z')).whatsappUrl).toContain('https://wa.me/4915737226286');
  });

  test('is absent, with a warning that has no number in it, when no number is usable', async () => {
    const config = require('../config/environment');
    const original = config.appointments;
    config.appointments = { clinicWhatsappNumber: '' };
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const { patient, dietician } = await setup();
      await confirmedAppointment(patient, dietician);

      expect(await connectAt('2026-06-02T06:00:00Z')).toBeNull();
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('no usable WhatsApp number'));
    } finally {
      config.appointments = original;
    }
  });

  test('is absent after the patient is reassigned, and the old number appears nowhere', async () => {
    const { patient, dietician } = await setup({ profile: { fullName: 'Old Dietician', whatsappNumber: '9876543210' } });
    await confirmedAppointment(patient, dietician);
    const newDietician = await createDietician();
    await createDietPlanRequest(patient, newDietician, { createdAt: new Date(Date.now() + 1000) });
    setClock('2026-06-02T06:00:00Z');

    const res = await list();

    expect(res.body.data.appointments[0].connect).toBeNull();
    expect(JSON.stringify(res.body)).not.toContain('9876543210');
  });

  test('the pre-filled greeting has the time and no patient details', async () => {
    const { patient, dietician } = await setup();
    await confirmedAppointment(patient, dietician);

    const connect = await connectAt('2026-06-02T06:00:00Z');

    expect(decodeURIComponent(connect.whatsappUrl.split('?text=')[1])).toBe(
      'Hello, this is about my appointment at 10:00 AM IST'
    );
  });
});

describe('GET /api/patient/appointments/slots', () => {
  test('returns every slot of the day with taken and available flags, without revealing who holds one', async () => {
    const { dietician } = await setup();
    await setupPatient('second', dietician);
    await book(SLOT, 'second-token');

    const res = await api('get', '/appointments/slots?date=2026-06-02', 'patient-token');

    expect(res.status).toBe(200);
    const { slots } = res.body.data;
    expect(slots).toHaveLength(16);
    expect(slots[0]).toMatchObject({ startsAt: SLOT, taken: true, available: false });
    expect(slots[1]).toMatchObject({ startsAt: OTHER_SLOT, taken: false, available: true });
    expect(JSON.stringify(res.body)).not.toContain('Test Patient');
  });

  test('a slot inside the lead time is not marked available', async () => {
    await setup();
    setClock('2026-06-02T03:00:00Z'); // 08:30 IST

    const res = await api('get', '/appointments/slots?date=2026-06-02', 'patient-token');

    const byStart = Object.fromEntries(res.body.data.slots.map((s) => [s.startsAt, s.available]));
    expect(byStart[SLOT]).toBe(false); // 10:00 IST, 1.5 h away
    expect(byStart['2026-06-02T05:00:00.000Z']).toBe(true); // 10:30 IST, 2 h away
  });

  test('a slot taken by a cancelled appointment is free again', async () => {
    await setup();
    const { body } = await book(SLOT);
    await api('post', `/appointments/${body.data.id}/cancel`, 'patient-token');

    const res = await api('get', '/appointments/slots?date=2026-06-02', 'patient-token');

    expect(res.body.data.slots[0]).toMatchObject({ taken: false, available: true });
  });

  test('is empty on a Sunday, 400 for a bad date, 403 without a dietician', async () => {
    await setup();
    const sunday = await api('get', '/appointments/slots?date=2026-06-07', 'patient-token');
    expect(sunday.body.data.slots).toEqual([]);
    expect((await api('get', '/appointments/slots?date=soon', 'patient-token')).status).toBe(400);
    expect((await api('get', '/appointments/slots', 'patient-token')).status).toBe(400);

    const loner = await createPatient();
    registerTestToken('loner-token', loner._id);
    const refused = await api('get', '/appointments/slots?date=2026-06-02', 'loner-token');
    expect(refused.status).toBe(403);
    expect(refused.body.error.code).toBe('NO_ASSIGNED_DIETICIAN');
  });
});
