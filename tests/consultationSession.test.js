const { connectTestDb, disconnectTestDb, clearTestDb } = require('./helpers/testDb');

jest.mock('../utils/supabaseAuth');
const { registerTestToken, clearTestTokens } = require('../utils/supabaseAuth');

jest.mock('../utils/push', () => ({ sendPushToTokens: jest.fn(), isEnabled: () => false }));
const { sendPushToTokens } = require('../utils/push');

let request, app;
let createPatient, createDietician, createDietPlanRequest;
let ConsultationSession, DietPlanRequest, Notification;

const HOUR = 60 * 60 * 1000;

beforeAll(async () => {
  await connectTestDb();
  request = require('supertest');
  app = require('../config/createApp')();
  ({ createPatient, createDietician, createDietPlanRequest } = require('./helpers/factories'));
  ({ ConsultationSession, DietPlanRequest, Notification } = require('../models'));
});

afterEach(async () => {
  clearTestTokens();
  sendPushToTokens.mockClear();
  await clearTestDb();
});

afterAll(async () => {
  await disconnectTestDb();
});

// An assigned patient/dietician pair with a bearer token for each.
async function assignedPair() {
  const patient = await createPatient({
    deviceTokens: [{ token: 'fcm-token-1', platform: 'android' }],
  });
  const dietician = await createDietician();
  await createDietPlanRequest(patient, dietician);
  registerTestToken('patient-token', patient._id);
  registerTestToken('dietician-token', dietician._id);
  return { patient, dietician };
}

const startSession = (patientId, token = 'dietician-token', body = {}) =>
  request(app)
    .post(`/api/dietician/patients/${patientId}/consultations`)
    .set('Authorization', `Bearer ${token}`)
    .send(body);

describe('POST /api/dietician/patients/:patientId/consultations', () => {
  test('an assigned dietician starts an open session and the patient is notified generically', async () => {
    const { patient, dietician } = await assignedPair();

    const res = await startSession(patient._id);

    expect(res.status).toBe(201);
    expect(res.body.data.status).toBe('open');
    const stored = await ConsultationSession.find({});
    expect(stored).toHaveLength(1);
    expect(String(stored[0].patientId)).toBe(String(patient._id));
    expect(String(stored[0].dieticianId)).toBe(String(dietician._id));

    const notifications = await Notification.find({ userId: patient._id });
    expect(notifications).toHaveLength(1);
    expect(notifications[0].type).toBe('consultation');
    expect(notifications[0].message).toBe('Your dietician is ready for a video consultation');
    expect(sendPushToTokens).toHaveBeenCalledTimes(1);
    const [tokens, payload] = sendPushToTokens.mock.calls[0];
    expect(tokens).toEqual(['fcm-token-1']);
    expect(payload.body).toBe('Your dietician is ready for a video consultation');
  });

  test('403s for a patient who is not assigned and stores nothing', async () => {
    const { patient } = await assignedPair();
    const otherDietician = await createDietician();
    registerTestToken('other-dietician-token', otherDietician._id);

    const res = await startSession(patient._id, 'other-dietician-token');

    expect(res.status).toBe(403);
    expect(await ConsultationSession.countDocuments()).toBe(0);
    expect(await Notification.countDocuments()).toBe(0);
  });

  test('403s for a patient caller', async () => {
    const { patient } = await assignedPair();

    const res = await startSession(patient._id, 'patient-token');

    expect(res.status).toBe(403);
  });

  test('400s for a malformed scheduledAt', async () => {
    const { patient } = await assignedPair();

    const res = await startSession(patient._id, 'dietician-token', { scheduledAt: 'not-a-date' });

    expect(res.status).toBe(400);
    expect(await ConsultationSession.countDocuments()).toBe(0);
  });

  test('reuses an unexpired open session instead of creating a second one', async () => {
    const { patient } = await assignedPair();

    const first = await startSession(patient._id);
    const second = await startSession(patient._id);

    expect(second.status).toBe(200);
    expect(second.body.data._id).toBe(first.body.data._id);
    expect(await ConsultationSession.countDocuments()).toBe(1);
    expect(await Notification.countDocuments()).toBe(1);
  });

  test('creates a new session when the open one has expired', async () => {
    const { patient, dietician } = await assignedPair();
    await ConsultationSession.create({
      patientId: patient._id,
      dieticianId: dietician._id,
      scheduledAt: new Date(Date.now() - 3 * HOUR),
    });

    const res = await startSession(patient._id);

    expect(res.status).toBe(201);
    expect(await ConsultationSession.countDocuments()).toBe(2);
  });
});

describe('POST /api/dietician/consultations/:id/end', () => {
  test('the session dietician ends it, and ending again is a no-op', async () => {
    const { patient } = await assignedPair();
    const { body } = await startSession(patient._id);

    const first = await request(app)
      .post(`/api/dietician/consultations/${body.data._id}/end`)
      .set('Authorization', 'Bearer dietician-token');
    const again = await request(app)
      .post(`/api/dietician/consultations/${body.data._id}/end`)
      .set('Authorization', 'Bearer dietician-token');

    expect(first.status).toBe(200);
    expect(again.status).toBe(200);
    expect((await ConsultationSession.findById(body.data._id)).status).toBe('ended');
  });

  test('403s for another dietician and leaves the session open', async () => {
    const { patient } = await assignedPair();
    const { body } = await startSession(patient._id);
    const other = await createDietician();
    registerTestToken('other-dietician-token', other._id);

    const res = await request(app)
      .post(`/api/dietician/consultations/${body.data._id}/end`)
      .set('Authorization', 'Bearer other-dietician-token');

    expect(res.status).toBe(403);
    expect((await ConsultationSession.findById(body.data._id)).status).toBe('open');
  });

  test('404s for an unknown session', async () => {
    await assignedPair();

    const res = await request(app)
      .post('/api/dietician/consultations/000000000000000000000009/end')
      .set('Authorization', 'Bearer dietician-token');

    expect(res.status).toBe(404);
  });
});

describe('GET /api/patient/consultations/current', () => {
  const current = () =>
    request(app).get('/api/patient/consultations/current').set('Authorization', 'Bearer patient-token');

  test('returns null when there is no session', async () => {
    await assignedPair();

    const res = await current();

    expect(res.status).toBe(200);
    expect(res.body.data).toBeNull();
  });

  test('returns the open session with the dietician name', async () => {
    const { patient } = await assignedPair();
    const { body } = await startSession(patient._id);

    const res = await current();

    expect(res.status).toBe(200);
    expect(res.body.data.id).toBe(body.data._id);
    expect(res.body.data.status).toBe('open');
    expect(res.body.data.dietician.name).toBe('Test Dietician');
  });

  test('treats an open session past its window as ended', async () => {
    const { patient, dietician } = await assignedPair();
    await ConsultationSession.create({
      patientId: patient._id,
      dieticianId: dietician._id,
      scheduledAt: new Date(Date.now() - 3 * HOUR),
    });

    const res = await current();

    expect(res.body.data).toBeNull();
  });

  test('does not return an ended session', async () => {
    const { patient } = await assignedPair();
    const { body } = await startSession(patient._id);
    await request(app)
      .post(`/api/dietician/consultations/${body.data._id}/end`)
      .set('Authorization', 'Bearer dietician-token');

    const res = await current();

    expect(res.body.data).toBeNull();
  });

  test('returns null once the patient is reassigned to another dietician', async () => {
    const { patient } = await assignedPair();
    await startSession(patient._id);
    const newDietician = await createDietician();
    await DietPlanRequest.updateMany({ patient: patient._id }, { $set: { dieticianId: newDietician._id } });

    const res = await current();

    expect(res.status).toBe(200);
    expect(res.body.data).toBeNull();
  });

  test('skips an unassigned dietician session and returns the assigned one', async () => {
    const { patient, dietician } = await assignedPair();
    const former = await createDietician();
    await ConsultationSession.create({
      patientId: patient._id,
      dieticianId: former._id,
      scheduledAt: new Date(Date.now() + 5 * 60 * 1000),
    });
    const kept = await ConsultationSession.create({ patientId: patient._id, dieticianId: dietician._id });

    const res = await current();

    expect(res.body.data.id).toBe(String(kept._id));
  });

  test("does not return another patient's session", async () => {
    const { patient, dietician } = await assignedPair();
    await startSession(patient._id);
    const stranger = await createPatient();
    await createDietPlanRequest(stranger, dietician);
    registerTestToken('stranger-token', stranger._id);

    const res = await request(app)
      .get('/api/patient/consultations/current')
      .set('Authorization', 'Bearer stranger-token');

    expect(res.body.data).toBeNull();
  });

  test('403s for a dietician', async () => {
    await assignedPair();

    const res = await request(app)
      .get('/api/patient/consultations/current')
      .set('Authorization', 'Bearer dietician-token');

    expect(res.status).toBe(403);
  });
});
