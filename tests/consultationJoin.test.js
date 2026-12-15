const { connectTestDb, disconnectTestDb, clearTestDb } = require('./helpers/testDb');

jest.mock('../utils/supabaseAuth');
const { registerTestToken, clearTestTokens } = require('../utils/supabaseAuth');

let request, app, config;
let createPatient, createDietician, createDietPlanRequest;
let ConsultationSession, ConsultationConsent, DietPlanRequest, User;

const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;
const API_SECRET = 'consult-api-secret-value';
const CONNECTION = {
  url: 'wss://video.example.test',
  token: 'livekit-jwt',
  room: 'room',
  expires_at: '2026-01-01T00:00:00Z',
};

let originalFetch;
let originalConsult;

beforeAll(async () => {
  await connectTestDb();
  request = require('supertest');
  app = require('../config/createApp')();
  config = require('../config/environment');
  ({ createPatient, createDietician, createDietPlanRequest } = require('./helpers/factories'));
  ({ ConsultationSession, ConsultationConsent, DietPlanRequest, User } = require('../models'));
  originalFetch = global.fetch;
  originalConsult = config.consult;
});

beforeEach(() => {
  config.consult = {
    ...originalConsult,
    apiUrl: 'https://consult.example.test',
    apiSecret: API_SECRET,
    aiEnabled: true,
  };
  global.fetch = jest.fn().mockResolvedValue({ ok: true, status: 200, json: async () => CONNECTION });
});

afterEach(async () => {
  clearTestTokens();
  await clearTestDb();
});

afterAll(async () => {
  global.fetch = originalFetch;
  config.consult = originalConsult;
  await disconnectTestDb();
});

// Patient + assigned dietician with tokens, and an open session scheduled now.
async function setup(sessionOverrides = {}) {
  const patient = await createPatient();
  const dietician = await createDietician();
  await createDietPlanRequest(patient, dietician);
  registerTestToken('patient-token', patient._id);
  registerTestToken('dietician-token', dietician._id);
  const session = await ConsultationSession.create({
    patientId: patient._id,
    dieticianId: dietician._id,
    ...sessionOverrides,
  });
  return { patient, dietician, session };
}

const patientJoin = (sessionId, body, token = 'patient-token') =>
  request(app)
    .post(`/api/patient/consultations/${sessionId}/join`)
    .set('Authorization', `Bearer ${token}`)
    .send(body);

const dieticianJoin = (sessionId, body, token = 'dietician-token') =>
  request(app)
    .post(`/api/dietician/consultations/${sessionId}/join`)
    .set('Authorization', `Bearer ${token}`)
    .send(body);

const sentBody = () => JSON.parse(global.fetch.mock.calls[0][1].body);

describe('POST /api/patient/consultations/:id/join', () => {
  test('consent yes: stores a yes row and asks for an AI token', async () => {
    const { patient, session } = await setup();

    const res = await patientJoin(session._id, { ai_consent: true });

    expect(res.status).toBe(200);
    expect(res.body.data).toEqual(CONNECTION);
    const [url, init] = global.fetch.mock.calls[0];
    expect(url).toBe(`https://consult.example.test/v1/rooms/${session._id}/token`);
    expect(init.headers.Authorization).toBe(`Bearer ${API_SECRET}`);
    expect(sentBody()).toEqual({
      identity: `user-${patient._id}`,
      name: 'Test Patient',
      role: 'user',
      ai_consent: true,
      ttl_minutes: 120,
    });
    const rows = await ConsultationConsent.find({ sessionId: session._id });
    expect(rows).toHaveLength(1);
    expect(rows[0].aiConsent).toBe(true);
    expect(rows[0].textVersion).toBe('v1-draft');
    expect(String(rows[0].patientId)).toBe(String(patient._id));
  });

  test('falls back to a generic name when the patient has no full name', async () => {
    const { patient, session } = await setup();
    await User.updateOne({ _id: patient._id }, { $unset: { 'profile.fullName': 1 } });

    await patientJoin(session._id, { ai_consent: true });

    expect(sentBody().name).toBe('Patient');
  });

  test('consent no: stores a no row and the token carries ai_consent false', async () => {
    const { session } = await setup();

    const res = await patientJoin(session._id, { ai_consent: false });

    expect(res.status).toBe(200);
    expect(sentBody().ai_consent).toBe(false);
    const rows = await ConsultationConsent.find({ sessionId: session._id });
    expect(rows.map((r) => r.aiConsent)).toEqual([false]);
  });

  test('a missing answer is a no', async () => {
    const { session } = await setup();

    const res = await patientJoin(session._id, {});

    expect(res.status).toBe(200);
    expect(sentBody().ai_consent).toBe(false);
    const rows = await ConsultationConsent.find({ sessionId: session._id });
    expect(rows.map((r) => r.aiConsent)).toEqual([false]);
  });

  test('only a boolean true counts as consent', async () => {
    const { session } = await setup();

    await patientJoin(session._id, { ai_consent: 'true' });

    expect(sentBody().ai_consent).toBe(false);
  });

  test('switch off: ai_consent is false whatever the request says and no consent row is written', async () => {
    config.consult = { ...config.consult, aiEnabled: false };
    const { session } = await setup();

    const res = await patientJoin(session._id, { ai_consent: true });

    expect(res.status).toBe(200);
    expect(sentBody().ai_consent).toBe(false);
    expect(await ConsultationConsent.countDocuments()).toBe(0);
  });

  test('a later explicit no supersedes an earlier yes with a newer row', async () => {
    const { session } = await setup();

    await patientJoin(session._id, { ai_consent: true });
    await patientJoin(session._id, { ai_consent: false });

    const latest = await ConsultationConsent.findOne({ sessionId: session._id }).sort({ at: -1, _id: -1 });
    expect(latest.aiConsent).toBe(false);
    expect(await ConsultationConsent.countDocuments()).toBe(2);
  });

  test('a rejoin with no answer keeps an earlier yes and writes no extra row', async () => {
    const { session } = await setup();
    await patientJoin(session._id, { ai_consent: true });
    global.fetch.mockClear();

    const res = await patientJoin(session._id, {});

    expect(res.status).toBe(200);
    expect(sentBody().ai_consent).toBe(true);
    expect(await ConsultationConsent.countDocuments()).toBe(1);
    // The webhook reads this row, so delivered AI fields are kept.
    const latest = await ConsultationConsent.findOne({ sessionId: session._id });
    expect(latest.aiConsent).toBe(true);
    expect(latest.withdrawnAt).toBeNull();
  });

  test('a non-boolean answer on rejoin counts as no answer', async () => {
    const { session } = await setup();
    await patientJoin(session._id, { ai_consent: true });
    global.fetch.mockClear();

    await patientJoin(session._id, { ai_consent: 'false' });

    expect(sentBody().ai_consent).toBe(true);
    expect(await ConsultationConsent.countDocuments()).toBe(1);
  });

  test('a rejoin with no answer after a withdrawal stays withdrawn', async () => {
    const { session } = await setup();
    await patientJoin(session._id, { ai_consent: true });
    await request(app)
      .post(`/api/patient/consultations/${session._id}/consent/withdraw`)
      .set('Authorization', 'Bearer patient-token');
    global.fetch.mockClear();

    await patientJoin(session._id, {});

    expect(sentBody().ai_consent).toBe(false);
    expect(await ConsultationConsent.countDocuments()).toBe(1);
  });

  test('an explicit yes after a withdrawal supersedes it', async () => {
    const { session } = await setup();
    await patientJoin(session._id, { ai_consent: true });
    await request(app)
      .post(`/api/patient/consultations/${session._id}/consent/withdraw`)
      .set('Authorization', 'Bearer patient-token');
    global.fetch.mockClear();

    await patientJoin(session._id, { ai_consent: true });

    expect(sentBody().ai_consent).toBe(true);
    const latest = await ConsultationConsent.findOne({ sessionId: session._id }).sort({ at: -1, _id: -1 });
    expect(latest.aiConsent).toBe(true);
    expect(latest.withdrawnAt).toBeNull();
  });

  test('403s once the patient is reassigned to another dietician and requests no token', async () => {
    const { patient, session } = await setup();
    const newDietician = await createDietician();
    await DietPlanRequest.updateMany({ patient: patient._id }, { $set: { dieticianId: newDietician._id } });

    const res = await patientJoin(session._id, { ai_consent: true });

    expect(res.status).toBe(403);
    expect(global.fetch).not.toHaveBeenCalled();
    expect(await ConsultationConsent.countDocuments()).toBe(0);
  });

  test('403s for a patient who is not in the session and requests no token', async () => {
    const { session } = await setup();
    const stranger = await createPatient();
    registerTestToken('stranger-token', stranger._id);

    const res = await patientJoin(session._id, { ai_consent: true }, 'stranger-token');

    expect(res.status).toBe(403);
    expect(global.fetch).not.toHaveBeenCalled();
    expect(await ConsultationConsent.countDocuments()).toBe(0);
  });

  test('409s for an ended session', async () => {
    const { session } = await setup({ status: 'ended' });

    const res = await patientJoin(session._id, { ai_consent: true });

    expect(res.status).toBe(409);
    expect(res.body.message).toMatch(/ended/i);
    expect(global.fetch).not.toHaveBeenCalled();
  });

  test('409s for a cancelled session', async () => {
    const { session } = await setup({ status: 'cancelled' });

    const res = await patientJoin(session._id, {});

    expect(res.status).toBe(409);
    expect(global.fetch).not.toHaveBeenCalled();
  });

  test('409s more than 10 minutes before the start and allows 9 minutes before', async () => {
    const early = await setup({ scheduledAt: new Date(Date.now() + 11 * MINUTE) });
    const tooEarly = await patientJoin(early.session._id, {});
    expect(tooEarly.status).toBe(409);
    expect(global.fetch).not.toHaveBeenCalled();

    const soon = await ConsultationSession.create({
      patientId: early.patient._id,
      dieticianId: early.dietician._id,
      scheduledAt: new Date(Date.now() + 9 * MINUTE),
    });
    const ok = await patientJoin(soon._id, {});
    expect(ok.status).toBe(200);
  });

  test('409s more than 2 hours after the start and creates no consent row', async () => {
    const { session } = await setup({ scheduledAt: new Date(Date.now() - 2 * HOUR - MINUTE) });

    const res = await patientJoin(session._id, { ai_consent: true });

    expect(res.status).toBe(409);
    expect(global.fetch).not.toHaveBeenCalled();
    expect(await ConsultationConsent.countDocuments()).toBe(0);
  });

  test('502s with a generic message when the consult service fails and leaks nothing', async () => {
    global.fetch = jest.fn().mockRejectedValue(new Error(`boom ${API_SECRET}`));
    const { session } = await setup();

    const res = await patientJoin(session._id, { ai_consent: true });

    expect(res.status).toBe(502);
    expect(res.body.message).toBe('Video service is unavailable, try again');
    expect(JSON.stringify(res.body)).not.toContain(API_SECRET);
    expect(JSON.stringify(res.body)).not.toContain('boom');
  });

  test('502s when the consult service answers with an error status', async () => {
    global.fetch = jest.fn().mockResolvedValue({ ok: false, status: 500, json: async () => ({}) });
    const { session } = await setup();

    const res = await patientJoin(session._id, {});

    expect(res.status).toBe(502);
  });

  test('403s for a dietician caller', async () => {
    const { session } = await setup();

    const res = await patientJoin(session._id, {}, 'dietician-token');

    expect(res.status).toBe(403);
  });

  test('leaves patientConsented and firstConsultationId unchanged', async () => {
    const { patient, session } = await setup();
    await User.updateOne(
      { _id: patient._id },
      { $set: { 'status.patientConsented': true, 'status.firstConsultationId': session._id } }
    );

    await patientJoin(session._id, { ai_consent: true });

    const after = await User.findById(patient._id).lean();
    expect(after.status.patientConsented).toBe(true);
    expect(String(after.status.firstConsultationId)).toBe(String(session._id));
  });

  test('prior patientConsented does not imply AI consent', async () => {
    const { patient, session } = await setup();
    await User.updateOne({ _id: patient._id }, { $set: { 'status.patientConsented': true } });

    await patientJoin(session._id, {});

    expect(sentBody().ai_consent).toBe(false);
  });
});

describe('POST /api/dietician/consultations/:id/join', () => {
  test('issues a dietician token with name and ai_consent false', async () => {
    const { dietician, session } = await setup();

    const res = await dieticianJoin(session._id, {});

    expect(res.status).toBe(200);
    expect(res.body.data).toEqual(CONNECTION);
    expect(sentBody()).toEqual({
      identity: `dietician-${dietician._id}`,
      name: 'Test Dietician',
      role: 'dietician',
      ai_consent: false,
      ttl_minutes: 120,
    });
  });

  test('falls back to a generic name when the dietician has no full name', async () => {
    const { dietician, session } = await setup();
    await User.updateOne({ _id: dietician._id }, { $unset: { 'profile.fullName': 1 } });

    await dieticianJoin(session._id, {});

    expect(sentBody().name).toBe('Dietician');
  });

  test('ignores an ai_consent value and creates no consent record', async () => {
    const { session } = await setup();

    const res = await dieticianJoin(session._id, { ai_consent: true });

    expect(res.status).toBe(200);
    expect(sentBody().ai_consent).toBe(false);
    expect(await ConsultationConsent.countDocuments()).toBe(0);
  });

  test('403s for a dietician who is not the session dietician', async () => {
    const { session } = await setup();
    const other = await createDietician();
    registerTestToken('other-dietician-token', other._id);

    const res = await dieticianJoin(session._id, {}, 'other-dietician-token');

    expect(res.status).toBe(403);
    expect(global.fetch).not.toHaveBeenCalled();
  });

  test('403s for a patient caller', async () => {
    const { session } = await setup();

    const res = await dieticianJoin(session._id, {}, 'patient-token');

    expect(res.status).toBe(403);
  });

  test('403s for the session dietician once the patient is reassigned', async () => {
    const { patient, session } = await setup();
    const newDietician = await createDietician();
    await DietPlanRequest.updateMany({ patient: patient._id }, { $set: { dieticianId: newDietician._id } });

    const joined = await dieticianJoin(session._id, {});
    const ended = await request(app)
      .post(`/api/dietician/consultations/${session._id}/end`)
      .set('Authorization', 'Bearer dietician-token');

    expect(joined.status).toBe(403);
    expect(ended.status).toBe(403);
    expect(global.fetch).not.toHaveBeenCalled();
    expect((await ConsultationSession.findById(session._id)).status).toBe('open');
  });

  test('409s for an ended session', async () => {
    const { session } = await setup({ status: 'ended' });

    const res = await dieticianJoin(session._id, {});

    expect(res.status).toBe(409);
    expect(global.fetch).not.toHaveBeenCalled();
  });

  test('502s when the consult service fails', async () => {
    global.fetch = jest.fn().mockRejectedValue(new Error('down'));
    const { session } = await setup();

    const res = await dieticianJoin(session._id, {});

    expect(res.status).toBe(502);
  });
});
