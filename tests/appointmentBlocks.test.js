const { connectTestDb, disconnectTestDb, clearTestDb } = require('./helpers/testDb');

jest.mock('../utils/supabaseAuth');
jest.mock('../utils/push', () => ({ sendPushToTokens: jest.fn(), isEnabled: () => false }));
const { registerTestToken, clearTestTokens } = require('../utils/supabaseAuth');

let request, app, rules;
let createPatient, createDietician, createDietPlanRequest;
let Appointment, AppointmentBlock;

// Monday 2026-06-01 05:30 IST.
const NOW = new Date('2026-06-01T00:00:00Z');
// Tuesday 2 June: 10:00 IST is 04:30Z.
const TUESDAY = '2026-06-02';
const TEN = '2026-06-02T04:30:00.000Z'; // 10:00 IST
const ELEVEN = '2026-06-02T05:30:00.000Z'; // 11:00 IST

beforeAll(async () => {
  await connectTestDb();
  request = require('supertest');
  app = require('../config/createApp')();
  rules = require('../utils/appointmentRules');
  ({ createPatient, createDietician, createDietPlanRequest } = require('./helpers/factories'));
  ({ Appointment, AppointmentBlock } = require('../models'));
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

async function setup() {
  const dietician = await createDietician();
  registerTestToken('dietician-token', dietician._id);
  const patient = await createPatient();
  await createDietPlanRequest(patient, dietician);
  registerTestToken('patient-token', patient._id);
  return { dietician, patient };
}

const dieticianApi = (method, path, body, token = 'dietician-token') => {
  const req = request(app)[method](`/api/dietician${path}`).set('Authorization', `Bearer ${token}`);
  return body === undefined ? req : req.send(body);
};
const patientApi = (method, path, body) => {
  const req = request(app)[method](`/api/patient${path}`).set('Authorization', 'Bearer patient-token');
  return body === undefined ? req : req.send(body);
};
const block = (startsAt, endsAt, extra = {}) => dieticianApi('post', '/appointments/blocks', { startsAt, endsAt, ...extra });
const slotsOf = async () => (await patientApi('get', `/appointments/slots?date=${TUESDAY}`)).body.data.slots;
const slotAt = (slots, iso) => slots.find((s) => new Date(s.startsAt).toISOString() === iso);

describe('rules.overlapsBlock', () => {
  const b = [{ startsAt: new Date(TEN), endsAt: new Date(ELEVEN) }];

  test('a slot inside the block overlaps, one that only touches it does not', () => {
    expect(rules.overlapsBlock(new Date(TEN), b, 30)).toBe(true);
    expect(rules.overlapsBlock(new Date('2026-06-02T05:00:00.000Z'), b, 30)).toBe(true);
    expect(rules.overlapsBlock(new Date(ELEVEN), b, 30)).toBe(false); // starts when the block ends
    expect(rules.overlapsBlock(new Date('2026-06-02T04:00:00.000Z'), b, 30)).toBe(false); // ends when it starts
    expect(rules.overlapsBlock(new Date('2026-06-02T04:15:00.000Z'), b, 30)).toBe(true); // partly inside
  });

  test('no blocks never overlap', () => {
    expect(rules.overlapsBlock(new Date(TEN), [], 30)).toBe(false);
  });
});

describe('dietician blocks', () => {
  test('creates, lists and removes a block with a note', async () => {
    await setup();

    const created = await block(TEN, ELEVEN, { note: '  Lunch  ' });
    expect(created.status).toBe(201);
    expect(created.body.data).toMatchObject({ note: 'Lunch', affectedAppointments: 0 });

    const listed = await dieticianApi('get', '/appointments/blocks');
    expect(listed.body.data).toHaveLength(1);
    expect(listed.body.data[0].id).toBe(created.body.data.id);
    expect(listed.body.data[0].affectedAppointments).toBeUndefined();

    const removed = await dieticianApi('delete', `/appointments/blocks/${created.body.data.id}`);
    expect(removed.status).toBe(200);
    expect((await dieticianApi('get', '/appointments/blocks')).body.data).toEqual([]);
    // Removing it again still succeeds.
    expect((await dieticianApi('delete', `/appointments/blocks/${created.body.data.id}`)).status).toBe(200);
  });

  test('a block that has ended is not listed', async () => {
    const { dietician } = await setup();
    await AppointmentBlock.create({
      dieticianId: dietician._id,
      startsAt: new Date('2026-05-30T04:30:00Z'),
      endsAt: new Date('2026-05-30T05:30:00Z'),
    });

    expect((await dieticianApi('get', '/appointments/blocks')).body.data).toEqual([]);
  });

  test.each([
    ['a start without a timezone', '2026-06-02T10:00:00', ELEVEN],
    ['no end', TEN, undefined],
    ['an end before the start', ELEVEN, TEN],
    ['an end equal to the start', TEN, TEN],
    ['a time that has passed', '2026-05-30T04:30:00.000Z', '2026-05-30T05:30:00.000Z'],
    ['a block longer than 31 days', TEN, '2026-08-01T05:30:00.000Z'],
    ['a start more than 180 days ahead', '2027-01-01T04:30:00.000Z', '2027-01-01T05:30:00.000Z'],
  ])('refuses %s', async (_label, startsAt, endsAt) => {
    await setup();

    const res = await block(startsAt, endsAt);

    expect(res.status).toBe(400);
    expect(await AppointmentBlock.countDocuments()).toBe(0);
  });

  test('refuses a note over 200 characters', async () => {
    await setup();

    expect((await block(TEN, ELEVEN, { note: 'x'.repeat(201) })).status).toBe(400);
  });

  test("cannot remove another dietician's block", async () => {
    const { dietician } = await setup();
    const other = await createDietician();
    registerTestToken('other-token', other._id);
    const mine = await AppointmentBlock.create({
      dieticianId: dietician._id,
      startsAt: new Date(TEN),
      endsAt: new Date(ELEVEN),
    });

    await dieticianApi('delete', `/appointments/blocks/${mine._id}`, undefined, 'other-token');

    expect(await AppointmentBlock.countDocuments({ _id: mine._id })).toBe(1);
    expect((await dieticianApi('get', '/appointments/blocks', undefined, 'other-token')).body.data).toEqual([]);
  });

  test('a malformed id is a 400, and a patient token is refused', async () => {
    await setup();

    expect((await dieticianApi('delete', '/appointments/blocks/nope')).status).toBe(400);
    expect((await dieticianApi('get', '/appointments/blocks', undefined, 'patient-token')).status).toBe(403);
  });
});

describe('what a block does to booking', () => {
  test('the covered slots are unavailable to the patient, the rest stay free', async () => {
    await setup();
    await block(TEN, ELEVEN); // 10:00 to 11:00 IST: the 10:00 and 10:30 slots

    const slots = await slotsOf();

    expect(slotAt(slots, TEN)).toMatchObject({ available: false, blocked: true, taken: false });
    expect(slotAt(slots, '2026-06-02T05:00:00.000Z')).toMatchObject({ available: false, blocked: true });
    expect(slotAt(slots, ELEVEN)).toMatchObject({ available: true, blocked: false });
  });

  test('a blocked slot cannot be requested, and can once the block is removed', async () => {
    await setup();
    const created = await block(TEN, ELEVEN);

    const refused = await patientApi('post', '/appointments', { startsAt: TEN });
    expect(refused.status).toBe(400);
    expect(refused.body.error.code).toBe('SLOT_NOT_OFFERED');
    expect(await Appointment.countDocuments()).toBe(0);

    await dieticianApi('delete', `/appointments/blocks/${created.body.data.id}`);
    expect((await patientApi('post', '/appointments', { startsAt: TEN })).status).toBe(201);
  });

  test("another dietician's block does not touch this patient's slots", async () => {
    await setup();
    const other = await createDietician();
    await AppointmentBlock.create({ dieticianId: other._id, startsAt: new Date(TEN), endsAt: new Date(ELEVEN) });

    expect(slotAt(await slotsOf(), TEN).available).toBe(true);
  });

  test('blocking over an existing appointment leaves it, and says how many are inside', async () => {
    const { dietician, patient } = await setup();
    const booked = await Appointment.create({
      patientId: patient._id,
      dieticianId: dietician._id,
      startsAt: new Date(TEN),
      status: 'confirmed',
      slotKey: Appointment.slotKeyFor(dietician._id, TEN),
    });

    const res = await block('2026-06-02T04:00:00.000Z', '2026-06-02T06:00:00.000Z');

    expect(res.status).toBe(201);
    expect(res.body.data.affectedAppointments).toBe(1);
    expect((await Appointment.findById(booked._id)).status).toBe('confirmed');
  });

  test('a block ending exactly when an appointment starts does not count it', async () => {
    const { dietician, patient } = await setup();
    await Appointment.create({
      patientId: patient._id,
      dieticianId: dietician._id,
      startsAt: new Date(ELEVEN),
      slotKey: Appointment.slotKeyFor(dietician._id, ELEVEN),
    });

    const res = await block(TEN, ELEVEN);

    expect(res.body.data.affectedAppointments).toBe(0);
  });
});
