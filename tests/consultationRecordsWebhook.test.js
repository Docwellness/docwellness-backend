const { connectTestDb, disconnectTestDb, clearTestDb } = require('./helpers/testDb');

let request, app, config;
let createPatient, createDietician;
let ConsultationSession, ConsultationConsent, ConsultationRecord, FirstConsultation, DietPlan;
let signConsultBody, purgeAiContent;

const { contractExample } = require('./helpers/consultRecordContract');

const SECRET = 'webhook-secret-for-tests';
const PATH = '/api/internal/consultation-records';
const MARKER = 'PATIENT-VALUE-MARKER-4821';

let originalConsult;

beforeAll(async () => {
  await connectTestDb();
  request = require('supertest');
  app = require('../config/createApp')();
  config = require('../config/environment');
  ({ createPatient, createDietician } = require('./helpers/factories'));
  ({
    ConsultationSession,
    ConsultationConsent,
    ConsultationRecord,
    FirstConsultation,
    DietPlan,
  } = require('../models'));
  ({ signConsultBody } = require('../utils/consultSignature'));
  ({ purgeAiContent } = require('../utils/consultRecordPurge'));
  originalConsult = config.consult;
});

beforeEach(() => {
  config.consult = { ...originalConsult, webhookSecret: SECRET };
});

afterEach(async () => {
  jest.restoreAllMocks();
  await clearTestDb();
});

afterAll(async () => {
  config.consult = originalConsult;
  await disconnectTestDb();
});

// The default consent grant starts before the default payload's `saved_at`
// (2026-01-01T10:30:00Z), so the content was generated while consent was active.
const GRANT_AT = new Date('2026-01-01T09:00:00Z');

// By default the patient has said yes to AI notes, so AI fields are kept.
async function setup({ consent = true } = {}) {
  const patient = await createPatient();
  const dietician = await createDietician();
  const session = await ConsultationSession.create({
    patientId: patient._id,
    dieticianId: dietician._id,
  });
  if (consent) {
    await ConsultationConsent.create({
      sessionId: session._id,
      patientId: patient._id,
      aiConsent: true,
      textVersion: 'v1-draft',
      at: GRANT_AT,
    });
  }
  return { patient, dietician, session };
}

const payloadFor = ({ patient, dietician, session }, overrides = {}) => ({
  event: 'consultation.record',
  session_id: 'consult-session-1',
  consultation_id: String(session._id),
  client: { identity: `user-${patient._id}`, name: 'Test Patient' },
  dietician: { identity: `dietician-${dietician._id}`, name: 'Test Dietician' },
  ai_consent: true,
  final: true,
  form_version: 'v1',
  started_at: '2026-01-01T10:00:00Z',
  saved_at: '2026-01-01T10:30:00Z',
  unconfirmed_fields: ['diet_history'],
  fields: {
    diet_history: {
      label: 'Diet history',
      value: MARKER,
      unit: null,
      status: 'suggested',
      source: 'asked',
      confidence: 'medium',
      evidence: 'quoted words',
    },
    dietician_note: {
      label: 'Dietician note',
      value: 'typed by dietician',
      unit: null,
      status: 'confirmed',
      source: 'host',
      confidence: null,
      evidence: null,
    },
  },
  ...overrides,
});

// A single field under `key`, in the contract's object form.
const fieldMap = (key, overrides) => ({
  [key]: { label: key, value: null, unit: null, status: 'confirmed', source: 'host', ...overrides },
});

const nowSeconds = () => String(Math.floor(Date.now() / 1000));

// Posts exactly `rawBody` with a signature over those bytes unless overridden.
function deliver(rawBody, { timestamp = nowSeconds(), signature, secret = SECRET, headers = {} } = {}) {
  const body = typeof rawBody === 'string' ? rawBody : JSON.stringify(rawBody);
  const sig = signature ?? signConsultBody({ secret, timestamp, rawBody: Buffer.from(body) });
  return request(app)
    .post(PATH)
    .set('Content-Type', 'application/json')
    .set('X-Consult-Timestamp', timestamp)
    .set('X-Consult-Signature', sig)
    .set(headers)
    .send(body);
}

describe('POST /api/internal/consultation-records authentication', () => {
  test('stores a correctly signed record and answers 204 with an empty body', async () => {
    const ctx = await setup();

    const res = await deliver(payloadFor(ctx));

    expect(res.status).toBe(204);
    expect(res.text).toBe('');
    const records = await ConsultationRecord.find({});
    expect(records).toHaveLength(1);
    expect(records[0].state).toBe('saved');
    expect(String(records[0].patientId)).toBe(String(ctx.patient._id));
    expect(String(records[0].dieticianId)).toBe(String(ctx.dietician._id));
  });

  test('401s a wrong signature and stores nothing', async () => {
    const ctx = await setup();

    const res = await deliver(payloadFor(ctx), { secret: 'another-secret' });

    expect(res.status).toBe(401);
    expect(await ConsultationRecord.countDocuments()).toBe(0);
  });

  test('401s a missing signature header', async () => {
    const ctx = await setup();

    const res = await request(app)
      .post(PATH)
      .set('Content-Type', 'application/json')
      .set('X-Consult-Timestamp', nowSeconds())
      .send(JSON.stringify(payloadFor(ctx)));

    expect(res.status).toBe(401);
    expect(await ConsultationRecord.countDocuments()).toBe(0);
  });

  test('401s a stale timestamp even with a matching signature', async () => {
    const ctx = await setup();
    const stale = String(Math.floor(Date.now() / 1000) - 301);

    const res = await deliver(payloadFor(ctx), { timestamp: stale });

    expect(res.status).toBe(401);
    expect(await ConsultationRecord.countDocuments()).toBe(0);
  });

  test('401s when the body bytes differ from what was signed', async () => {
    const ctx = await setup();
    const body = JSON.stringify(payloadFor(ctx));
    const timestamp = nowSeconds();
    const signature = signConsultBody({ secret: SECRET, timestamp, rawBody: Buffer.from(body) });
    const reordered = JSON.stringify(Object.fromEntries(Object.entries(JSON.parse(body)).reverse()));

    const res = await deliver(reordered, { timestamp, signature });

    expect(res.status).toBe(401);
    expect(await ConsultationRecord.countDocuments()).toBe(0);
  });

  test('401s every delivery when the webhook secret is not configured', async () => {
    config.consult = { ...originalConsult, webhookSecret: undefined };
    const ctx = await setup();

    const res = await deliver(payloadFor(ctx), { secret: '' });

    expect(res.status).toBe(401);
    expect(await ConsultationRecord.countDocuments()).toBe(0);
  });

  test('401s an unsigned delivery when no consult secret is configured (parked video code stays inert)', async () => {
    config.consult = { ...originalConsult, webhookSecret: undefined };
    const ctx = await setup();

    const res = await request(app)
      .post(PATH)
      .set('Content-Type', 'application/json')
      .send(JSON.stringify(payloadFor(ctx)));

    expect(res.status).toBe(401);
    expect(await ConsultationRecord.countDocuments()).toBe(0);
  });

  test('422s a signed body that is not JSON', async () => {
    const res = await deliver('not json at all');

    expect(res.status).toBe(422);
  });
});

describe('POST /api/internal/consultation-records validation and matching', () => {
  test('422s an oversized field value and stores nothing', async () => {
    const ctx = await setup();
    const body = payloadFor(ctx, {
      fields: fieldMap('diet_history', { value: 'x'.repeat(2001) }),
    });

    const res = await deliver(body);

    expect(res.status).toBe(422);
    expect(await ConsultationRecord.countDocuments()).toBe(0);
  });

  test('422s an identity mismatch and stores nothing', async () => {
    const ctx = await setup();
    const other = await createPatient();

    const res = await deliver(payloadFor(ctx, { client: { identity: `user-${other._id}` } }));

    expect(res.status).toBe(422);
    expect(await ConsultationRecord.countDocuments()).toBe(0);
  });

  test('422s a dietician identity that is not the session dietician', async () => {
    const ctx = await setup();

    const res = await deliver(payloadFor(ctx, { dietician: { identity: `dietician-${ctx.patient._id}` } }));

    expect(res.status).toBe(422);
    expect(await ConsultationRecord.countDocuments()).toBe(0);
  });

  test('tolerates bare ids in the identity objects', async () => {
    const ctx = await setup();

    const res = await deliver(
      payloadFor(ctx, {
        client: { identity: String(ctx.patient._id) },
        dietician: { identity: String(ctx.dietician._id) },
      })
    );

    expect(res.status).toBe(204);
    expect(await ConsultationRecord.countDocuments()).toBe(1);
  });

  test('stores the contract example: signed raw body, 204, one record with labels and units', async () => {
    const ctx = await setup();
    // Only the three ids are swapped for the ones the test database holds.
    const example = contractExample();
    example.consultation_id = String(ctx.session._id);
    example.client.identity = `user-${ctx.patient._id}`;
    example.dietician.identity = `dietician-${ctx.dietician._id}`;

    const res = await deliver(example, { headers: { 'Idempotency-Key': example.session_id } });

    expect(res.status).toBe(204);
    const records = await ConsultationRecord.find({}).lean();
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({
      consultSessionId: '20261020-221500-a1b2c3',
      state: 'saved',
      aiConsent: true,
    });
    expect(records[0].fields.map(({ key, label, value, unit, status, source, confidence }) => ({
      key, label, value, unit, status, source, confidence,
    }))).toEqual([
      { key: 'current_weight_kg', label: 'Current weight', value: 72.5, unit: 'kg', status: 'confirmed', source: 'asked', confidence: 'high' },
      { key: 'conditions', label: 'Medical conditions', value: ['Thyroid'], unit: null, status: 'confirmed', source: 'volunteered', confidence: 'high' },
      { key: 'sleep_hours', label: 'Sleep per night', value: null, unit: 'hours', status: 'empty', source: null, confidence: null },
    ]);
    expect(JSON.stringify(records[0])).not.toContain('seventy two');
  });

  test('422s the old assumed shape (flat ids, field array) and stores nothing', async () => {
    const ctx = await setup();
    const old = {
      session_id: 'consult-session-1',
      consultation_id: String(ctx.session._id),
      client_id: `user-${ctx.patient._id}`,
      dietician_id: `dietician-${ctx.dietician._id}`,
      ai_consent: true,
      final: true,
      fields: [{ key: 'diet_history', status: 'confirmed', value: 'x', source: 'host' }],
    };

    const res = await deliver(old);

    expect(res.status).toBe(422);
    expect(await ConsultationRecord.countDocuments()).toBe(0);
  });

  test('answers 204 and stores nothing for an unknown session', async () => {
    const ctx = await setup();
    await ConsultationSession.deleteOne({ _id: ctx.session._id });

    const res = await deliver(payloadFor(ctx));

    expect(res.status).toBe(204);
    expect(await ConsultationRecord.countDocuments()).toBe(0);
  });

  test('answers 204 for a consultation id that is not an ObjectId', async () => {
    const ctx = await setup();

    const res = await deliver(payloadFor(ctx, { consultation_id: 'room-from-elsewhere' }));

    expect(res.status).toBe(204);
    expect(await ConsultationRecord.countDocuments()).toBe(0);
  });
});

describe('POST /api/internal/consultation-records idempotency and precedence', () => {
  test('the same record twice leaves one row and both answers are 204', async () => {
    const ctx = await setup();

    const first = await deliver(payloadFor(ctx));
    const second = await deliver(payloadFor(ctx));

    expect(first.status).toBe(204);
    expect(second.status).toBe(204);
    expect(await ConsultationRecord.countDocuments()).toBe(1);
  });

  test('concurrent duplicates leave one row', async () => {
    const ctx = await setup();

    const results = await Promise.all([
      deliver(payloadFor(ctx)),
      deliver(payloadFor(ctx)),
      deliver(payloadFor(ctx)),
    ]);

    expect(results.map((r) => r.status)).toEqual([204, 204, 204]);
    expect(await ConsultationRecord.countDocuments()).toBe(1);
  });

  test('a draft after a final leaves the final unchanged', async () => {
    const ctx = await setup();
    await deliver(payloadFor(ctx));

    const res = await deliver(
      payloadFor(ctx, { final: false, fields: fieldMap('diet_history', { status: 'empty' }) })
    );

    expect(res.status).toBe(204);
    const record = await ConsultationRecord.findOne({});
    expect(record.final).toBe(true);
    expect(record.state).toBe('saved');
    expect(record.fields.map((f) => f.key)).toEqual(['diet_history', 'dietician_note']);
  });

  test('a final replaces a stored draft', async () => {
    const ctx = await setup();
    await deliver(payloadFor(ctx, { final: false }));
    expect((await ConsultationRecord.findOne({})).state).toBe('draft');

    const res = await deliver(payloadFor(ctx, { final: true }));

    expect(res.status).toBe(204);
    const records = await ConsultationRecord.find({});
    expect(records).toHaveLength(1);
    expect(records[0].state).toBe('saved');
    expect(records[0].final).toBe(true);
  });

  test('a newer draft replaces an older draft', async () => {
    const ctx = await setup();
    await deliver(payloadFor(ctx, { final: false }));

    await deliver(
      payloadFor(ctx, {
        final: false,
        fields: fieldMap('dietician_note', { value: 'newer' }),
      })
    );

    const record = await ConsultationRecord.findOne({});
    expect(record.state).toBe('draft');
    expect(record.fields.map((f) => f.value)).toEqual(['newer']);
  });

  test('an older out-of-order draft does not replace a newer stored draft', async () => {
    const ctx = await setup();
    await deliver(
      payloadFor(ctx, { final: false, saved_at: '2026-01-01T10:30:00Z', fields: fieldMap('dietician_note', { value: 'newer' }) })
    );

    const res = await deliver(
      payloadFor(ctx, { final: false, saved_at: '2026-01-01T10:10:00Z', fields: fieldMap('dietician_note', { value: 'older' }) })
    );

    expect(res.status).toBe(204);
    const record = await ConsultationRecord.findOne({});
    expect(record.fields.map((f) => f.value)).toEqual(['newer']);
    expect(record.savedAt.toISOString()).toBe('2026-01-01T10:30:00.000Z');
  });

  test('a final replaces a stored draft even when its savedAt is older', async () => {
    const ctx = await setup();
    await deliver(payloadFor(ctx, { final: false, saved_at: '2026-01-01T10:30:00Z' }));

    await deliver(payloadFor(ctx, { final: true, saved_at: '2026-01-01T10:10:00Z' }));

    const record = await ConsultationRecord.findOne({});
    expect(record.state).toBe('saved');
    expect(record.savedAt.toISOString()).toBe('2026-01-01T10:10:00.000Z');
  });

  test('a stored draft whose ids differ is not replaced and answers 503', async () => {
    const ctx = await setup();
    await deliver(payloadFor(ctx, { final: false }));
    const otherPatient = await createPatient();
    await ConsultationRecord.updateOne({}, { $set: { patientId: otherPatient._id } });

    const res = await deliver(payloadFor(ctx, { final: true }));

    expect(res.status).toBe(503);
    const record = await ConsultationRecord.findOne({});
    expect(record.state).toBe('draft');
    expect(String(record.patientId)).toBe(String(otherPatient._id));
  });

  test('a second final and a later draft do not replace a saved record', async () => {
    const ctx = await setup();
    await deliver(payloadFor(ctx));
    const before = await ConsultationRecord.findOne({}).lean();

    const secondFinal = await deliver(
      payloadFor(ctx, { fields: fieldMap('dietician_note', { value: 'second final' }) })
    );
    const laterDraft = await deliver(
      payloadFor(ctx, { final: false, fields: fieldMap('dietician_note', { value: 'later draft' }) })
    );

    expect(secondFinal.status).toBe(204);
    expect(laterDraft.status).toBe(204);
    const after = await ConsultationRecord.findOne({}).lean();
    expect(after.state).toBe('saved');
    expect(after.fields).toEqual(before.fields);
    expect(await ConsultationRecord.countDocuments()).toBe(1);
  });

  test('a final that races a draft insert replaces the draft instead of being dropped', async () => {
    const ctx = await setup();
    // The final's draft lookup finds nothing; a draft lands before its insert.
    jest.spyOn(ConsultationRecord, 'findOne').mockImplementationOnce(() => ({
      select: () => ({
        lean: async () => {
          await ConsultationRecord.create({
            sessionId: ctx.session._id,
            consultSessionId: 'consult-session-1',
            patientId: ctx.patient._id,
            dieticianId: ctx.dietician._id,
            state: 'draft',
          });
          return null;
        },
      }),
    }));

    const res = await deliver(payloadFor(ctx, { final: true }));

    expect(res.status).toBe(204);
    const records = await ConsultationRecord.find({});
    expect(records).toHaveLength(1);
    expect(records[0].state).toBe('saved');
    expect(records[0].final).toBe(true);
    expect(records[0].fields.map((f) => f.key)).toEqual(['diet_history', 'dietician_note']);
  });

  test('a duplicate key that matches no stored record is not acknowledged', async () => {
    const ctx = await setup();
    jest.spyOn(ConsultationRecord, 'create').mockRejectedValueOnce(Object.assign(new Error('E11000'), { code: 11000 }));

    const res = await deliver(payloadFor(ctx));

    expect(res.status).toBe(503);
    expect(await ConsultationRecord.countDocuments()).toBe(0);
  });

  test('a second consult session id for the same room gets its own record', async () => {
    const ctx = await setup();

    const first = await deliver(payloadFor(ctx, { session_id: 'consult-session-1' }));
    const second = await deliver(payloadFor(ctx, { session_id: 'consult-session-2' }));

    expect(first.status).toBe(204);
    expect(second.status).toBe(204);
    const records = await ConsultationRecord.find({}).sort({ consultSessionId: 1 });
    expect(records.map((r) => r.consultSessionId)).toEqual(['consult-session-1', 'consult-session-2']);
    expect(new Set(records.map((r) => String(r.sessionId))).size).toBe(1);
  });

  test.each(['reviewed', 'discarded'])('a %s record is not replaced', async (state) => {
    const ctx = await setup();
    await deliver(payloadFor(ctx, { final: false }));
    await ConsultationRecord.updateOne(
      {},
      { $set: { state, fields: state === 'discarded' ? [] : undefined } }
    );
    const before = await ConsultationRecord.findOne({}).lean();

    const res = await deliver(payloadFor(ctx, { final: true }));

    expect(res.status).toBe(204);
    const after = await ConsultationRecord.findOne({}).lean();
    expect(after.state).toBe(state);
    expect(after.fields).toEqual(before.fields);
    expect(await ConsultationRecord.countDocuments()).toBe(1);
  });
});

describe('POST /api/internal/consultation-records consent and content', () => {
  test('a withdrawn consent keeps only host fields', async () => {
    const ctx = await setup({ consent: false });
    await ConsultationConsent.create({
      sessionId: ctx.session._id,
      patientId: ctx.patient._id,
      aiConsent: true,
      textVersion: 'v1-draft',
      withdrawnAt: new Date(),
    });

    const res = await deliver(payloadFor(ctx));

    expect(res.status).toBe(204);
    const record = await ConsultationRecord.findOne({});
    expect(record.fields.map((f) => f.key)).toEqual(['dietician_note']);
    expect(record.fields.every((f) => f.source === 'host')).toBe(true);
    expect(record.aiConsent).toBe(false);
    expect(record.unconfirmedFields).toEqual([]);
    expect(JSON.stringify(record)).not.toContain(MARKER);
  });

  test('a payload with ai_consent false keeps only host fields', async () => {
    const ctx = await setup();

    await deliver(payloadFor(ctx, { ai_consent: false }));

    const record = await ConsultationRecord.findOne({});
    expect(record.fields.map((f) => f.key)).toEqual(['dietician_note']);
    expect(record.aiConsent).toBe(false);
  });

  test.each([
    ['no consent row exists', null],
    ['the latest row is a no', { aiConsent: false }],
  ])('%s: host fields only although the payload says ai_consent true', async (_name, row) => {
    const ctx = await setup({ consent: false });
    if (row) {
      await ConsultationConsent.create({
        sessionId: ctx.session._id,
        patientId: ctx.patient._id,
        textVersion: 'v1-draft',
        ...row,
      });
    }

    const res = await deliver(payloadFor(ctx, { ai_consent: true }));

    expect(res.status).toBe(204);
    const record = await ConsultationRecord.findOne({});
    expect(record.fields.map((f) => f.key)).toEqual(['dietician_note']);
    expect(record.aiConsent).toBe(false);
    expect(record.unconfirmedFields).toEqual([]);
    expect(JSON.stringify(record)).not.toContain(MARKER);
  });

  test('a later consent row that is not withdrawn lets AI fields through', async () => {
    const ctx = await setup({ consent: false });
    await ConsultationConsent.create({
      sessionId: ctx.session._id,
      patientId: ctx.patient._id,
      aiConsent: true,
      textVersion: 'v1-draft',
      withdrawnAt: new Date('2026-01-01T08:30:00Z'),
      at: new Date('2026-01-01T08:00:00Z'),
    });
    await ConsultationConsent.create({
      sessionId: ctx.session._id,
      patientId: ctx.patient._id,
      aiConsent: true,
      textVersion: 'v1-draft',
      at: GRANT_AT,
    });

    await deliver(payloadFor(ctx));

    const record = await ConsultationRecord.findOne({});
    expect(record.fields).toHaveLength(2);
    expect(record.aiConsent).toBe(true);
    expect(record.unconfirmedFields).toEqual(['diet_history']);
  });

  describe('a withdrawal followed by a re-grant', () => {
    // First grant 08:00, withdrawn 10:45, explicit re-grant 11:00.
    async function withdrawnThenRegranted() {
      const ctx = await setup({ consent: false });
      await ConsultationConsent.create({
        sessionId: ctx.session._id,
        patientId: ctx.patient._id,
        aiConsent: true,
        textVersion: 'v1-draft',
        at: new Date('2026-01-01T08:00:00Z'),
        withdrawnAt: new Date('2026-01-01T10:45:00Z'),
      });
      await ConsultationConsent.create({
        sessionId: ctx.session._id,
        patientId: ctx.patient._id,
        aiConsent: true,
        textVersion: 'v1-draft',
        at: new Date('2026-01-01T11:00:00Z'),
      });
      return ctx;
    }

    test('content saved before the re-grant is stored host-only', async () => {
      const ctx = await withdrawnThenRegranted();

      const res = await deliver(payloadFor(ctx, { saved_at: '2026-01-01T10:30:00Z' }));

      expect(res.status).toBe(204);
      const record = await ConsultationRecord.findOne({}).lean();
      expect(record.fields.map((f) => f.key)).toEqual(['dietician_note']);
      expect(record.aiConsent).toBe(false);
      expect(record.unconfirmedFields).toEqual([]);
      expect(JSON.stringify(record)).not.toContain(MARKER);
    });

    test('content saved after the re-grant keeps its AI fields', async () => {
      const ctx = await withdrawnThenRegranted();

      await deliver(payloadFor(ctx, { saved_at: '2026-01-01T11:30:00Z' }));

      const record = await ConsultationRecord.findOne({}).lean();
      expect(record.fields.map((f) => f.key)).toEqual(['diet_history', 'dietician_note']);
      expect(record.aiConsent).toBe(true);
    });

    test('a pre-grant delivery does not purge AI content another consult session holds', async () => {
      const ctx = await withdrawnThenRegranted();
      await deliver(payloadFor(ctx, { session_id: 'consult-session-A', saved_at: '2026-01-01T11:30:00Z' }));

      await deliver(payloadFor(ctx, { session_id: 'consult-session-B', saved_at: '2026-01-01T10:30:00Z' }));

      const a = await ConsultationRecord.findOne({ consultSessionId: 'consult-session-A' }).lean();
      expect(JSON.stringify(a)).toContain(MARKER);
      const b = await ConsultationRecord.findOne({ consultSessionId: 'consult-session-B' }).lean();
      expect(JSON.stringify(b)).not.toContain(MARKER);
    });
  });

  describe('the savedAt-versus-grant check', () => {
    const row = (ctx, overrides) =>
      ConsultationConsent.create({
        sessionId: ctx.session._id,
        patientId: ctx.patient._id,
        aiConsent: true,
        textVersion: 'v1-draft',
        ...overrides,
      });

    test('a first grant keeps AI fields even when savedAt is before the grant (skewed clock)', async () => {
      const ctx = await setup();

      await deliver(payloadFor(ctx, { saved_at: '2026-01-01T08:00:00Z' }));

      const record = await ConsultationRecord.findOne({}).lean();
      expect(record.fields).toHaveLength(2);
      expect(record.aiConsent).toBe(true);
    });

    test('a first grant keeps AI fields before the grant even with an unchanged-yes rejoin after it', async () => {
      const ctx = await setup();
      await row(ctx, { at: new Date('2026-01-01T11:00:00Z') });

      await deliver(payloadFor(ctx, { saved_at: '2026-01-01T08:00:00Z' }));

      const record = await ConsultationRecord.findOne({}).lean();
      expect(record.fields).toHaveLength(2);
      expect(record.aiConsent).toBe(true);
    });

    test('a withdrawal then re-grant still drops content from before the withdrawal, past an unchanged rejoin', async () => {
      const ctx = await setup({ consent: false });
      await row(ctx, { at: new Date('2026-01-01T08:00:00Z'), withdrawnAt: new Date('2026-01-01T10:45:00Z') });
      await row(ctx, { at: new Date('2026-01-01T11:00:00Z') });
      await row(ctx, { at: new Date('2026-01-01T11:20:00Z') });

      await deliver(payloadFor(ctx, { saved_at: '2026-01-01T10:30:00Z' }));

      const record = await ConsultationRecord.findOne({}).lean();
      expect(record.fields.map((f) => f.key)).toEqual(['dietician_note']);
      expect(record.aiConsent).toBe(false);
    });

    test('after a "no" then a yes, content older than the boundary minus the tolerance is host-only', async () => {
      const ctx = await setup({ consent: false });
      await row(ctx, { at: new Date('2026-01-01T08:00:00Z'), aiConsent: false });
      await row(ctx, { at: new Date('2026-01-01T11:00:00Z') });

      await deliver(payloadFor(ctx, { saved_at: '2026-01-01T10:54:00Z' }));

      const record = await ConsultationRecord.findOne({}).lean();
      expect(record.fields.map((f) => f.key)).toEqual(['dietician_note']);
    });

    test('after a re-grant, content within the tolerance of the boundary is kept', async () => {
      const ctx = await setup({ consent: false });
      await row(ctx, { at: new Date('2026-01-01T08:00:00Z'), withdrawnAt: new Date('2026-01-01T10:45:00Z') });
      await row(ctx, { at: new Date('2026-01-01T11:00:00Z') });

      await deliver(payloadFor(ctx, { saved_at: '2026-01-01T10:56:00Z' }));

      const record = await ConsultationRecord.findOne({}).lean();
      expect(record.fields).toHaveLength(2);
      expect(record.aiConsent).toBe(true);
    });

    const storedKeys = async () => (await ConsultationRecord.findOne({}).lean()).fields.map((f) => f.key);

    test('the grant boundary is the start of the last run, not the latest unchanged-yes rejoin', async () => {
      const ctx = await setup({ consent: false });
      await row(ctx, { at: new Date('2026-01-01T07:00:00Z'), withdrawnAt: new Date('2026-01-01T08:00:00Z') });
      await row(ctx, { at: new Date('2026-01-01T11:00:00Z') });
      await row(ctx, { at: new Date('2026-01-01T11:20:00Z') });

      await deliver(payloadFor(ctx, { saved_at: '2026-01-01T11:10:00Z' }));

      expect(await storedKeys()).toEqual(['diet_history', 'dietician_note']);
    });

    describe('a withdrawal shortly before the re-grant', () => {
      // Granted 09:00, withdrawn 10:00:00, re-granted 10:02:00.
      async function withdrawnTwoMinutesBeforeRegrant() {
        const ctx = await setup({ consent: false });
        await row(ctx, { at: new Date('2026-01-01T09:00:00Z'), withdrawnAt: new Date('2026-01-01T10:00:00Z') });
        await row(ctx, { at: new Date('2026-01-01T10:02:00Z') });
        return ctx;
      }

      test('a draft saved before the withdrawal is host-only although it is within the tolerance of the re-grant', async () => {
        const ctx = await withdrawnTwoMinutesBeforeRegrant();

        await deliver(payloadFor(ctx, { saved_at: '2026-01-01T09:59:30Z' }));

        expect(await storedKeys()).toEqual(['dietician_note']);
        expect(JSON.stringify(await ConsultationRecord.findOne({}).lean())).not.toContain(MARKER);
      });

      test('a draft saved at the moment of the withdrawal is host-only', async () => {
        const ctx = await withdrawnTwoMinutesBeforeRegrant();

        await deliver(payloadFor(ctx, { saved_at: '2026-01-01T10:00:00Z' }));

        expect(await storedKeys()).toEqual(['dietician_note']);
      });

      test('a draft saved after the withdrawal and within the tolerance of the re-grant is kept', async () => {
        const ctx = await withdrawnTwoMinutesBeforeRegrant();

        await deliver(payloadFor(ctx, { saved_at: '2026-01-01T10:00:30Z' }));

        expect(await storedKeys()).toEqual(['diet_history', 'dietician_note']);
      });
    });

    test('a withdrawal later than the next row is the floor when it is later than the run start', async () => {
      const ctx = await setup({ consent: false });
      // Withdrawn at 11:10, but the re-grant row was written at 11:00.
      await row(ctx, { at: new Date('2026-01-01T08:00:00Z'), withdrawnAt: new Date('2026-01-01T11:10:00Z') });
      await row(ctx, { at: new Date('2026-01-01T11:00:00Z') });

      await deliver(payloadFor(ctx, { session_id: 'before', saved_at: '2026-01-01T11:05:00Z' }));
      await deliver(payloadFor(ctx, { session_id: 'after', saved_at: '2026-01-01T11:15:00Z' }));

      const stored = async (id) => (await ConsultationRecord.findOne({ consultSessionId: id }).lean()).fields;
      expect((await stored('before')).map((f) => f.key)).toEqual(['dietician_note']);
      expect((await stored('after')).map((f) => f.key)).toEqual(['diet_history', 'dietician_note']);
    });

    describe('when the 500 newest consent rows are all one active-yes run', () => {
      // Oldest row read is 09:00; an earlier break may exist that was not read.
      let ctxTruncated;
      beforeEach(async () => {
        const ctx = await setup({ consent: false });
        const start = new Date('2026-01-01T09:00:00Z').getTime();
        await ConsultationConsent.insertMany(
          Array.from({ length: 500 }, (_, i) => ({
            sessionId: ctx.session._id,
            patientId: ctx.patient._id,
            aiConsent: true,
            textVersion: 'v1-draft',
            at: new Date(start + i * 60 * 1000),
          }))
        );
        ctxTruncated = ctx;
      });

      test('content saved more than the tolerance before the oldest row read is host-only', async () => {
        await deliver(payloadFor(ctxTruncated, { saved_at: '2026-01-01T08:54:00Z' }));

        expect(await storedKeys()).toEqual(['dietician_note']);
      });

      test('content saved after the oldest row read is kept', async () => {
        await deliver(payloadFor(ctxTruncated, { saved_at: '2026-01-01T09:30:00Z' }));

        expect(await storedKeys()).toEqual(['diet_history', 'dietician_note']);
      });
    });

    describe('the tolerance edge', () => {
      // Withdrawn 08:00, re-granted 11:00: the tolerance floor is 10:55:00.000.
      async function regrantedAtEleven() {
        const ctx = await setup({ consent: false });
        await row(ctx, { at: new Date('2026-01-01T07:00:00Z'), withdrawnAt: new Date('2026-01-01T08:00:00Z') });
        await row(ctx, { at: new Date('2026-01-01T11:00:00Z') });
        return ctx;
      }

      test('content saved exactly the tolerance before the re-grant is kept', async () => {
        const ctx = await regrantedAtEleven();

        await deliver(payloadFor(ctx, { saved_at: '2026-01-01T10:55:00.000Z' }));

        expect(await storedKeys()).toEqual(['diet_history', 'dietician_note']);
      });

      test('content saved one millisecond older is host-only', async () => {
        const ctx = await regrantedAtEleven();

        await deliver(payloadFor(ctx, { saved_at: '2026-01-01T10:54:59.999Z' }));

        expect(await storedKeys()).toEqual(['dietician_note']);
      });
    });

    describe('a "no" answer between two yes answers', () => {
      test('the run is only the last yes and the break is the "no" row', async () => {
        const ctx = await setup({ consent: false });
        await row(ctx, { at: new Date('2026-01-01T08:00:00Z') });
        await row(ctx, { at: new Date('2026-01-01T10:30:00Z'), aiConsent: false });
        await row(ctx, { at: new Date('2026-01-01T11:00:00Z') });

        await deliver(payloadFor(ctx, { session_id: 'before', saved_at: '2026-01-01T10:20:00Z' }));
        await deliver(payloadFor(ctx, { session_id: 'after', saved_at: '2026-01-01T10:58:00Z' }));

        const stored = async (id) => (await ConsultationRecord.findOne({ consultSessionId: id }).lean()).fields;
        expect((await stored('before')).map((f) => f.key)).toEqual(['dietician_note']);
        expect((await stored('after')).map((f) => f.key)).toEqual(['diet_history', 'dietician_note']);
      });

      test('a "no" then a yes uses the time of the "no" as the break', async () => {
        const ctx = await setup({ consent: false });
        await row(ctx, { at: new Date('2026-01-01T10:58:00Z'), aiConsent: false });
        await row(ctx, { at: new Date('2026-01-01T11:00:00Z') });

        // 10:56 is inside the tolerance of the re-grant but before the "no".
        await deliver(payloadFor(ctx, { session_id: 'before', saved_at: '2026-01-01T10:56:00Z' }));
        await deliver(payloadFor(ctx, { session_id: 'after', saved_at: '2026-01-01T10:59:00Z' }));

        const stored = async (id) => (await ConsultationRecord.findOne({ consultSessionId: id }).lean()).fields;
        expect((await stored('before')).map((f) => f.key)).toEqual(['dietician_note']);
        expect((await stored('after')).map((f) => f.key)).toEqual(['diet_history', 'dietician_note']);
      });
    });

    test('dropping pre-grant AI content logs one line with ids only', async () => {
      const ctx = await setup({ consent: false });
      await row(ctx, { at: new Date('2026-01-01T08:00:00Z'), withdrawnAt: new Date('2026-01-01T10:45:00Z') });
      await row(ctx, { at: new Date('2026-01-01T11:00:00Z') });
      const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
      const log = jest.spyOn(console, 'log').mockImplementation(() => {});

      await deliver(payloadFor(ctx, { session_id: 'consult-session-1\nforged line', saved_at: '2026-01-01T10:30:00Z' }));

      expect(warn).toHaveBeenCalledTimes(1);
      const line = warn.mock.calls[0].join(' ');
      expect(line).toContain(String(ctx.session._id));
      expect(line).toContain('consult-session-1');
      expect(line).not.toMatch(/[\r\n]/);
      const output = [...warn.mock.calls, ...log.mock.calls].flat().join(' ');
      expect(output).not.toContain(MARKER);
      expect(output).not.toContain('typed by dietician');
    });
  });

  test('a single grant keeps AI fields for content saved after it began', async () => {
    const ctx = await setup();

    await deliver(payloadFor(ctx, { saved_at: '2026-01-01T09:00:00Z' }));

    const record = await ConsultationRecord.findOne({}).lean();
    expect(record.fields).toHaveLength(2);
    expect(record.aiConsent).toBe(true);
  });

  test('a delivery without saved_at keeps AI fields while consent is active', async () => {
    const ctx = await setup();

    await deliver(payloadFor(ctx, { saved_at: null }));

    const record = await ConsultationRecord.findOne({}).lean();
    expect(record.fields).toHaveLength(2);
    expect(record.aiConsent).toBe(true);
  });

  test('a delivery that loses its session to patient erasure after the lookup leaves no record', async () => {
    const ctx = await setup();
    const realFindOne = ConsultationRecord.findOne.bind(ConsultationRecord);
    // The first record lookup runs after the session read and before the write:
    // the erasure removes the records and the session, then the write lands.
    jest.spyOn(ConsultationRecord, 'findOne').mockImplementationOnce((...args) => ({
      select: (fields) => ({
        lean: async () => {
          await ConsultationRecord.deleteMany({ sessionId: ctx.session._id });
          await ConsultationConsent.deleteMany({ sessionId: ctx.session._id });
          await ConsultationSession.deleteOne({ _id: ctx.session._id });
          return realFindOne(...args).select(fields).lean();
        },
      }),
    }));

    const res = await deliver(payloadFor(ctx));

    expect(res.status).toBe(204);
    expect(await ConsultationRecord.countDocuments({ consultSessionId: 'consult-session-1' })).toBe(0);
  });

  test('a withdrawal between the consent read and the write leaves no AI fields stored', async () => {
    const ctx = await setup();
    const realFindOne = ConsultationRecord.findOne.bind(ConsultationRecord);
    // The first record lookup runs after the consent read and before the write:
    // the patient withdraws and the withdrawal's purge finds no record yet.
    jest.spyOn(ConsultationRecord, 'findOne').mockImplementationOnce((...args) => ({
      select: (fields) => ({
        lean: async () => {
          await ConsultationConsent.updateOne({ sessionId: ctx.session._id }, { $set: { withdrawnAt: new Date() } });
          await purgeAiContent(ctx.session._id);
          return realFindOne(...args).select(fields).lean();
        },
      }),
    }));

    const res = await deliver(payloadFor(ctx));

    expect(res.status).toBe(204);
    const record = await ConsultationRecord.findOne({}).lean();
    expect(record.fields.map((f) => f.key)).toEqual(['dietician_note']);
    expect(record.aiConsent).toBe(false);
    expect(record.unconfirmedFields).toEqual([]);
    expect(JSON.stringify(record)).not.toContain(MARKER);
  });

  test('a retry after a failed purge removes the AI content the first delivery stored', async () => {
    const ctx = await setup();
    const realFindOne = ConsultationRecord.findOne.bind(ConsultationRecord);
    // The patient withdraws after the consent read; the withdrawal's own purge
    // is not simulated, so the content is written and the controller's purge
    // runs, and that purge fails.
    jest.spyOn(ConsultationRecord, 'findOne').mockImplementationOnce((...args) => ({
      select: (fields) => ({
        lean: async () => {
          await ConsultationConsent.updateOne({ sessionId: ctx.session._id }, { $set: { withdrawnAt: new Date() } });
          return realFindOne(...args).select(fields).lean();
        },
      }),
    }));
    jest.spyOn(ConsultationRecord, 'updateMany').mockRejectedValueOnce(new Error('purge failed'));
    jest.spyOn(console, 'error').mockImplementation(() => {});

    const first = await deliver(payloadFor(ctx));

    expect(first.status).toBe(500);
    expect(JSON.stringify(await ConsultationRecord.findOne({}).lean())).toContain(MARKER);

    const retry = await deliver(payloadFor(ctx));

    expect(retry.status).toBe(204);
    const record = await ConsultationRecord.findOne({}).lean();
    expect(record.fields.map((f) => f.key)).toEqual(['dietician_note']);
    expect(record.fields.every((f) => f.source === 'host')).toBe(true);
    expect(record.unconfirmedFields).toEqual([]);
    expect(record.aiConsent).toBe(false);
    expect(JSON.stringify(record)).not.toContain(MARKER);
  });

  test('a no-AI delivery for another consult session in the room leaves a consented record untouched', async () => {
    const ctx = await setup();
    await deliver(payloadFor(ctx, { session_id: 'consult-session-A' }));

    const res = await deliver(payloadFor(ctx, { session_id: 'consult-session-B', ai_consent: false }));

    expect(res.status).toBe(204);
    const a = await ConsultationRecord.findOne({ consultSessionId: 'consult-session-A' }).lean();
    expect(a.fields.map((f) => f.key)).toEqual(['diet_history', 'dietician_note']);
    expect(a.aiConsent).toBe(true);
    expect(JSON.stringify(a)).toContain(MARKER);
    const b = await ConsultationRecord.findOne({ consultSessionId: 'consult-session-B' }).lean();
    expect(b.fields.map((f) => f.key)).toEqual(['dietician_note']);
    expect(b.aiConsent).toBe(false);
    expect(JSON.stringify(b)).not.toContain(MARKER);
  });

  test('stores no evidence text', async () => {
    const ctx = await setup();

    await deliver(payloadFor(ctx));

    const raw = JSON.stringify(await ConsultationRecord.findOne({}).lean());
    expect(raw).not.toContain('evidence');
    expect(raw).not.toContain('quoted words');
  });

  test('does not touch FirstConsultation or DietPlan documents', async () => {
    const ctx = await setup();
    await DietPlan.create({
      patientId: ctx.patient._id,
      dieticianId: ctx.dietician._id,
      status: 'Active',
      startDate: new Date(),
    });
    const before = {
      firstConsultations: await FirstConsultation.countDocuments(),
      dietPlans: await DietPlan.find({}).lean(),
    };

    await deliver(payloadFor(ctx));

    expect(await FirstConsultation.countDocuments()).toBe(before.firstConsultations);
    expect(await DietPlan.find({}).lean()).toEqual(before.dietPlans);
  });

  test('writes no field value or secret to the console', async () => {
    const spies = ['log', 'info', 'warn', 'error', 'debug'].map((m) =>
      jest.spyOn(console, m).mockImplementation(() => {})
    );
    const ctx = await setup();

    await deliver(payloadFor(ctx));
    await deliver(payloadFor(ctx, { consultation_id: '65a1b2c3d4e5f60718293a4b' }));
    await deliver(payloadFor(ctx, { client: { identity: 'user-someone-else' } }));
    await deliver(payloadFor(ctx), { secret: 'wrong' });

    const output = spies.flatMap((s) => s.mock.calls).map((args) => args.map(String).join(' ')).join('\n');
    expect(output).not.toContain(MARKER);
    expect(output).not.toContain('typed by dietician');
    expect(output).not.toContain(SECRET);
  });
});
