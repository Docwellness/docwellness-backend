const { connectTestDb, disconnectTestDb, clearTestDb } = require('./helpers/testDb');

jest.mock('../utils/supabaseAuth');
const { registerTestToken, clearTestTokens } = require('../utils/supabaseAuth');

let request, app, config;
let createPatient, createDietician, createDietPlanRequest;
let ConsultationSession, ConsultationRecord, DietPlanRequest;
let signConsultBody;

const SECRET = 'webhook-secret-for-tests';
let originalConsult;

beforeAll(async () => {
  await connectTestDb();
  request = require('supertest');
  app = require('../config/createApp')();
  config = require('../config/environment');
  ({ createPatient, createDietician, createDietPlanRequest } = require('./helpers/factories'));
  ({ ConsultationSession, ConsultationRecord, DietPlanRequest } = require('../models'));
  ({ signConsultBody } = require('../utils/consultSignature'));
  originalConsult = config.consult;
});

beforeEach(() => {
  config.consult = { ...originalConsult, webhookSecret: SECRET };
});

afterEach(async () => {
  clearTestTokens();
  await clearTestDb();
});

afterAll(async () => {
  config.consult = originalConsult;
  await disconnectTestDb();
});

async function setup() {
  const patient = await createPatient();
  const dietician = await createDietician();
  await createDietPlanRequest(patient, dietician);
  registerTestToken('patient-token', patient._id);
  registerTestToken('dietician-token', dietician._id);
  const session = await ConsultationSession.create({
    patientId: patient._id,
    dieticianId: dietician._id,
  });
  const record = await ConsultationRecord.create({
    sessionId: session._id,
    consultSessionId: 'consult-session-1',
    patientId: patient._id,
    dieticianId: dietician._id,
    state: 'draft',
    fields: [
      {
        key: 'diet_history',
        label: 'Diet history',
        status: 'suggested',
        value: 'draft value',
        unit: null,
        source: 'asked',
        confidence: 'high',
      },
    ],
    unconfirmedFields: ['diet_history'],
  });
  return { patient, dietician, session, record };
}

const as = (token) => ({
  get: (path) => request(app).get(path).set('Authorization', `Bearer ${token}`),
  post: (path) => request(app).post(path).set('Authorization', `Bearer ${token}`).send({}),
});

async function otherDietician(token = 'other-dietician-token') {
  const other = await createDietician();
  registerTestToken(token, other._id);
  return other;
}

describe('GET consultation records', () => {
  test('the owner reads a record with fields, label, unit, status, source and confidence', async () => {
    const { record } = await setup();

    const res = await as('dietician-token').get(`/api/dietician/consultation-records/${record._id}`);

    expect(res.status).toBe(200);
    expect(res.body.data.state).toBe('draft');
    expect(res.body.data.fields).toEqual([
      {
        key: 'diet_history',
        label: 'Diet history',
        status: 'suggested',
        value: 'draft value',
        unit: null,
        source: 'asked',
        confidence: 'high',
      },
    ]);
  });

  test('another dietician gets 403 on read, review and discard', async () => {
    const { record } = await setup();
    await otherDietician();
    const other = as('other-dietician-token');

    expect((await other.get(`/api/dietician/consultation-records/${record._id}`)).status).toBe(403);
    expect((await other.post(`/api/dietician/consultation-records/${record._id}/review`)).status).toBe(403);
    expect((await other.post(`/api/dietician/consultation-records/${record._id}/discard`)).status).toBe(403);
    const stored = await ConsultationRecord.findById(record._id);
    expect(stored.state).toBe('draft');
    expect(stored.fields).toHaveLength(1);
  });

  test('the session dietician loses access once the patient is no longer assigned', async () => {
    const { record, patient } = await setup();
    await DietPlanRequest.deleteMany({ patient: patient._id });

    const res = await as('dietician-token').get(`/api/dietician/consultation-records/${record._id}`);

    expect(res.status).toBe(403);
  });

  test('the patient gets 403 from the dietician endpoints', async () => {
    const { record, patient } = await setup();
    const asPatient = as('patient-token');

    expect((await asPatient.get(`/api/dietician/consultation-records/${record._id}`)).status).toBe(403);
    expect(
      (await asPatient.get(`/api/dietician/patients/${patient._id}/consultation-records`)).status
    ).toBe(403);
    expect((await asPatient.post(`/api/dietician/consultation-records/${record._id}/review`)).status).toBe(403);
    expect((await asPatient.post(`/api/dietician/consultation-records/${record._id}/discard`)).status).toBe(403);
  });

  test('401s without a token', async () => {
    const { record } = await setup();

    const res = await request(app).get(`/api/dietician/consultation-records/${record._id}`);

    expect(res.status).toBe(401);
  });

  test('404s for an unknown record', async () => {
    await setup();

    const res = await as('dietician-token').get('/api/dietician/consultation-records/000000000000000000000009');

    expect(res.status).toBe(404);
  });

  test('lists the patient records newest first without field values, paginated', async () => {
    const { patient, dietician } = await setup();
    const newerSession = await ConsultationSession.create({
      patientId: patient._id,
      dieticianId: dietician._id,
    });
    const newer = await ConsultationRecord.create({
      sessionId: newerSession._id,
      consultSessionId: 'consult-session-2',
      patientId: patient._id,
      dieticianId: dietician._id,
      fields: [{ key: 'a', status: 'confirmed', value: 'x', source: 'host' }],
    });

    const res = await as('dietician-token').get(
      `/api/dietician/patients/${patient._id}/consultation-records?limit=1`
    );

    expect(res.status).toBe(200);
    expect(res.body.data.map((r) => r._id)).toEqual([String(newer._id)]);
    expect(res.body.data[0]).not.toHaveProperty('fields');
    expect(res.body.pagination).toMatchObject({ page: 1, limit: 1, total: 2, hasMore: true });
  });

  test('the list is 403 for a dietician the patient is not assigned to', async () => {
    const { patient } = await setup();
    await otherDietician();

    const res = await as('other-dietician-token').get(
      `/api/dietician/patients/${patient._id}/consultation-records`
    );

    expect(res.status).toBe(403);
  });

  test("the list hides records of another dietician's sessions for the same patient", async () => {
    const { patient } = await setup();
    const other = await otherDietician();
    await DietPlanRequest.create({
      patient: patient._id,
      dieticianId: other._id,
      startDateForDiet: new Date(),
      fullName: 'Test Patient',
    });

    const res = await as('other-dietician-token').get(
      `/api/dietician/patients/${patient._id}/consultation-records`
    );

    expect(res.status).toBe(200);
    expect(res.body.data).toEqual([]);
  });
});

describe('POST review and discard', () => {
  test('review sets the reviewed state and time, and a repeat is a no-op', async () => {
    const { record } = await setup();
    const owner = as('dietician-token');

    const first = await owner.post(`/api/dietician/consultation-records/${record._id}/review`);
    const again = await owner.post(`/api/dietician/consultation-records/${record._id}/review`);

    expect(first.status).toBe(200);
    expect(again.status).toBe(200);
    const stored = await ConsultationRecord.findById(record._id);
    expect(stored.state).toBe('reviewed');
    expect(stored.reviewedAt.toISOString()).toBe(first.body.data.reviewedAt);
    expect(stored.fields).toHaveLength(1);
  });

  test('discard clears the field values and keeps a tombstone', async () => {
    const { record } = await setup();

    const res = await as('dietician-token').post(`/api/dietician/consultation-records/${record._id}/discard`);

    expect(res.status).toBe(200);
    const stored = await ConsultationRecord.findById(record._id);
    expect(stored.state).toBe('discarded');
    expect(stored.fields).toHaveLength(0);
    expect(stored.unconfirmedFields).toHaveLength(0);
    expect(stored.discardedAt).toBeInstanceOf(Date);
    expect(JSON.stringify(res.body)).not.toContain('draft value');
  });

  test('a discarded record cannot be marked reviewed', async () => {
    const { record } = await setup();
    const owner = as('dietician-token');
    await owner.post(`/api/dietician/consultation-records/${record._id}/discard`);

    const res = await owner.post(`/api/dietician/consultation-records/${record._id}/review`);

    expect(res.status).toBe(409);
    expect((await ConsultationRecord.findById(record._id)).state).toBe('discarded');
  });

  test('a later delivery for a discarded session is acknowledged without storing', async () => {
    const { record, patient, dietician, session } = await setup();
    await as('dietician-token').post(`/api/dietician/consultation-records/${record._id}/discard`);
    const body = JSON.stringify({
      event: 'consultation.record',
      session_id: 'consult-session-1',
      consultation_id: String(session._id),
      client: { identity: `user-${patient._id}`, name: 'Test Patient' },
      dietician: { identity: `dietician-${dietician._id}`, name: 'Test Dietician' },
      ai_consent: true,
      final: true,
      fields: {
        diet_history: { label: 'Diet history', value: 'late value', unit: null, status: 'confirmed', source: 'host' },
      },
    });
    const timestamp = String(Math.floor(Date.now() / 1000));

    const res = await request(app)
      .post('/api/internal/consultation-records')
      .set('Content-Type', 'application/json')
      .set('X-Consult-Timestamp', timestamp)
      .set('X-Consult-Signature', signConsultBody({ secret: SECRET, timestamp, rawBody: Buffer.from(body) }))
      .send(body);

    expect(res.status).toBe(204);
    const stored = await ConsultationRecord.findById(record._id);
    expect(stored.state).toBe('discarded');
    expect(stored.fields).toHaveLength(0);
    expect(await ConsultationRecord.countDocuments()).toBe(1);
  });
});
