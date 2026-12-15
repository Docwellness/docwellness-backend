const mongoose = require('mongoose');
const { connectTestDb, disconnectTestDb, clearTestDb } = require('./helpers/testDb');

jest.mock('../utils/supabaseAuth');
const { registerTestToken, clearTestTokens } = require('../utils/supabaseAuth');

let request, app;
let createPatient, createDietician, createDietPlanRequest;
let ConsultationSession, ConsultationConsent, ConsultationRecord, DietPlanRequest, User;

beforeAll(async () => {
  await connectTestDb();
  request = require('supertest');
  app = require('../config/createApp')();
  ({ createPatient, createDietician, createDietPlanRequest } = require('./helpers/factories'));
  ({ ConsultationSession, ConsultationConsent, ConsultationRecord, DietPlanRequest, User } =
    require('../models'));
});

afterEach(async () => {
  jest.restoreAllMocks();
  clearTestTokens();
  await clearTestDb();
});

afterAll(async () => {
  await disconnectTestDb();
});

async function setup() {
  const patient = await createPatient();
  const dietician = await createDietician();
  await createDietPlanRequest(patient, dietician);
  registerTestToken('patient-token', patient._id);
  const session = await ConsultationSession.create({
    patientId: patient._id,
    dieticianId: dietician._id,
  });
  const consent = await ConsultationConsent.create({
    sessionId: session._id,
    patientId: patient._id,
    aiConsent: true,
    textVersion: 'v1-draft',
  });
  return { patient, dietician, session, consent };
}

const withdraw = (sessionId, token = 'patient-token') =>
  request(app)
    .post(`/api/patient/consultations/${sessionId}/consent/withdraw`)
    .set('Authorization', `Bearer ${token}`)
    .send({});

// A stored record with one AI field and one host field.
const storeRecord = (ctx, overrides = {}) =>
  ConsultationRecord.create({
    sessionId: ctx.session._id,
    consultSessionId: `consult-${new mongoose.Types.ObjectId()}`,
    patientId: ctx.patient._id,
    dieticianId: ctx.dietician._id,
    state: 'draft',
    aiConsent: true,
    fields: [
      { key: 'diet_history', status: 'suggested', value: 'AI-VALUE', source: 'asked' },
      { key: 'dietician_note', status: 'confirmed', value: 'typed', source: 'host' },
    ],
    unconfirmedFields: ['diet_history'],
    ...overrides,
  });

describe('POST /api/patient/consultations/:id/consent/withdraw purge', () => {
  test('leaves only host fields on a stored draft and keeps the row', async () => {
    const ctx = await setup();
    const record = await storeRecord(ctx);

    await withdraw(ctx.session._id);

    const after = await ConsultationRecord.findById(record._id).lean();
    expect(after.fields.map((f) => f.key)).toEqual(['dietician_note']);
    expect(after.unconfirmedFields).toEqual([]);
    expect(after.aiConsent).toBe(false);
    expect(after.state).toBe('draft');
    expect(JSON.stringify(after)).not.toContain('AI-VALUE');
  });

  test.each(['saved', 'reviewed'])('also purges a %s record', async (state) => {
    const ctx = await setup();
    const record = await storeRecord(ctx, { state });

    await withdraw(ctx.session._id);

    const after = await ConsultationRecord.findById(record._id).lean();
    expect(after.fields.map((f) => f.key)).toEqual(['dietician_note']);
    expect(after.aiConsent).toBe(false);
    expect(after.state).toBe(state);
  });

  test('leaves a discarded record untouched', async () => {
    const ctx = await setup();
    const record = await storeRecord(ctx, { state: 'discarded' });
    const before = await ConsultationRecord.findById(record._id).lean();

    await withdraw(ctx.session._id);

    expect(await ConsultationRecord.findById(record._id).lean()).toEqual(before);
  });

  test('leaves a record of another session untouched', async () => {
    const ctx = await setup();
    const otherSession = await ConsultationSession.create({
      patientId: ctx.patient._id,
      dieticianId: ctx.dietician._id,
    });
    const record = await storeRecord({ ...ctx, session: otherSession });
    const before = await ConsultationRecord.findById(record._id).lean();

    await withdraw(ctx.session._id);

    expect(await ConsultationRecord.findById(record._id).lean()).toEqual(before);
  });

  test('a draft replaced while the purge runs is purged, not overwritten with stale fields', async () => {
    const ctx = await setup();
    const record = await storeRecord(ctx);
    // Just before the purge writes, the webhook replaces the draft's content.
    const replaceDraft = () =>
      ConsultationRecord.updateOne(
        { _id: record._id },
        {
          $set: {
            fields: [
              { key: 'new_ai_field', status: 'suggested', value: 'NEWER-AI-VALUE', source: 'asked' },
              { key: 'dietician_note', status: 'confirmed', value: 'newer typed', source: 'host' },
            ],
            unconfirmedFields: ['new_ai_field'],
          },
        }
      );
    // Only updateMany is spied on: the purge is one server-side update. A purge
    // that read the record, filtered in memory and wrote it back would not go
    // through updateMany, so it would write its stale copy over the newer fields
    // and this test would fail on the NEWER-AI-VALUE check.
    const realUpdateMany = ConsultationRecord.updateMany.bind(ConsultationRecord);
    jest.spyOn(ConsultationRecord, 'updateMany').mockImplementationOnce(async (...args) => {
      await replaceDraft();
      return realUpdateMany(...args);
    });

    await withdraw(ctx.session._id);

    const after = await ConsultationRecord.findById(record._id).lean();
    expect(after.fields.map((f) => [f.key, f.value])).toEqual([['dietician_note', 'newer typed']]);
    expect(after.unconfirmedFields).toEqual([]);
    expect(after.aiConsent).toBe(false);
    expect(JSON.stringify(after)).not.toContain('NEWER-AI-VALUE');
  });

  test('a legacy record without unconfirmedFields is purged to an empty array, not null', async () => {
    const ctx = await setup();
    // Inserted through the collection so schema defaults do not fill the arrays.
    const { insertedId } = await ConsultationRecord.collection.insertOne({
      sessionId: ctx.session._id,
      consultSessionId: `consult-${new mongoose.Types.ObjectId()}`,
      patientId: ctx.patient._id,
      dieticianId: ctx.dietician._id,
      state: 'saved',
      aiConsent: true,
      fields: [{ key: 'diet_history', status: 'suggested', value: 'AI-VALUE', source: 'asked' }],
    });

    await withdraw(ctx.session._id);

    const after = await ConsultationRecord.collection.findOne({ _id: insertedId });
    expect(after.fields).toEqual([]);
    expect(after.unconfirmedFields).toEqual([]);
    expect(after.aiConsent).toBe(false);
  });

  test('a second withdraw changes nothing more', async () => {
    const ctx = await setup();
    const record = await storeRecord(ctx);
    await withdraw(ctx.session._id);
    const afterFirst = await ConsultationRecord.findById(record._id).lean();

    await withdraw(ctx.session._id);

    expect(await ConsultationRecord.findById(record._id).lean()).toEqual(afterFirst);
  });
});

describe('POST /api/patient/consultations/:id/consent/withdraw', () => {
  test('sets withdrawnAt on the latest consent row', async () => {
    const { session, consent } = await setup();
    const newer = await ConsultationConsent.create({
      sessionId: session._id,
      patientId: consent.patientId,
      aiConsent: true,
      textVersion: 'v1-draft',
      at: new Date(Date.now() + 1000),
    });

    const res = await withdraw(session._id);

    expect(res.status).toBe(200);
    expect(res.body.data.withdrawnAt).toBeTruthy();
    expect((await ConsultationConsent.findById(newer._id)).withdrawnAt).toBeInstanceOf(Date);
    expect((await ConsultationConsent.findById(consent._id)).withdrawnAt).toBeNull();
  });

  test('a repeat is a no-op that keeps the first withdrawal time', async () => {
    const { session, consent } = await setup();

    const first = await withdraw(session._id);
    const second = await withdraw(session._id);

    expect(second.status).toBe(200);
    expect(second.body.data.withdrawnAt).toBe(first.body.data.withdrawnAt);
    const stored = await ConsultationConsent.findById(consent._id);
    expect(stored.withdrawnAt.toISOString()).toBe(first.body.data.withdrawnAt);
  });

  test('succeeds with no change when the patient has no consent row', async () => {
    const { session, consent } = await setup();
    await ConsultationConsent.deleteOne({ _id: consent._id });

    const res = await withdraw(session._id);

    expect(res.status).toBe(200);
    expect(res.body.data.withdrawnAt).toBeNull();
  });

  test("403s for a different patient and leaves the consent row alone", async () => {
    const { session, consent } = await setup();
    const other = await createPatient();
    registerTestToken('other-patient-token', other._id);

    const res = await withdraw(session._id, 'other-patient-token');

    expect(res.status).toBe(403);
    expect((await ConsultationConsent.findById(consent._id)).withdrawnAt).toBeNull();
  });

  test('403s for a dietician', async () => {
    const { session, dietician } = await setup();
    registerTestToken('dietician-token', dietician._id);

    const res = await withdraw(session._id, 'dietician-token');

    expect(res.status).toBe(403);
  });

  test('404s for an unknown session', async () => {
    await setup();

    const res = await withdraw('000000000000000000000009');

    expect(res.status).toBe(404);
  });

  test('still works after the patient is reassigned to another dietician', async () => {
    const { patient, session } = await setup();
    const newDietician = await createDietician();
    await DietPlanRequest.updateMany({ patient: patient._id }, { $set: { dieticianId: newDietician._id } });

    const res = await withdraw(session._id);

    expect(res.status).toBe(200);
    expect(res.body.data.withdrawnAt).toBeTruthy();
  });

  test('leaves patientConsented untouched', async () => {
    const { patient, session } = await setup();
    await User.updateOne({ _id: patient._id }, { $set: { 'status.patientConsented': true } });

    await withdraw(session._id);

    expect((await User.findById(patient._id)).status.patientConsented).toBe(true);
  });
});
