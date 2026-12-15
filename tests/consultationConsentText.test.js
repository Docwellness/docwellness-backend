const { connectTestDb, disconnectTestDb, clearTestDb } = require('./helpers/testDb');

jest.mock('../utils/supabaseAuth');
const { registerTestToken, clearTestTokens } = require('../utils/supabaseAuth');

let request, app, config;
let createPatient, createDietician;

beforeAll(async () => {
  await connectTestDb();
  request = require('supertest');
  app = require('../config/createApp')();
  config = require('../config/environment');
  ({ createPatient, createDietician } = require('./helpers/factories'));
});

afterEach(async () => {
  clearTestTokens();
  await clearTestDb();
});

afterAll(async () => {
  await disconnectTestDb();
});

describe('GET /api/patient/consultations/ai-consent-text', () => {
  const originalConsult = () => config.consult;
  let saved;

  beforeEach(() => {
    saved = originalConsult();
  });

  afterEach(() => {
    config.consult = saved;
  });

  test('401s without a token', async () => {
    const res = await request(app).get('/api/patient/consultations/ai-consent-text');
    expect(res.status).toBe(401);
  });

  test('403s for a dietician', async () => {
    const dietician = await createDietician();
    registerTestToken('dietician-token', dietician._id);

    const res = await request(app)
      .get('/api/patient/consultations/ai-consent-text')
      .set('Authorization', 'Bearer dietician-token');

    expect(res.status).toBe(403);
  });

  test('returns the draft version with legal placeholders', async () => {
    const patient = await createPatient();
    registerTestToken('patient-token', patient._id);

    const res = await request(app)
      .get('/api/patient/consultations/ai-consent-text')
      .set('Authorization', 'Bearer patient-token');

    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.data.version).toBe('v1-draft');
    expect(res.body.data.text).toContain('[TODO-LEGAL');
  });

  test('says the display name is shared with the video service', async () => {
    const patient = await createPatient();
    registerTestToken('patient-token', patient._id);

    const res = await request(app)
      .get('/api/patient/consultations/ai-consent-text')
      .set('Authorization', 'Bearer patient-token');

    expect(res.body.data.text).toMatch(/name is shared with the video service/);
    expect(res.body.data.text).toMatch(/TODO-LEGAL: approved wording on sharing your display name/);
  });

  test.each([false, true])('aiEnabled mirrors the config switch (%p)', async (aiEnabled) => {
    config.consult = { ...saved, aiEnabled };
    const patient = await createPatient();
    registerTestToken('patient-token', patient._id);

    const res = await request(app)
      .get('/api/patient/consultations/ai-consent-text')
      .set('Authorization', 'Bearer patient-token');

    expect(res.body.data.aiEnabled).toBe(aiEnabled);
  });
});
