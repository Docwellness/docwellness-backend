const mongoose = require('mongoose');
const { connectTestDb, disconnectTestDb, clearTestDb } = require('./helpers/testDb');

let ConsultationSession, ConsultationConsent, ConsultationRecord;

const oid = () => new mongoose.Types.ObjectId();

// Names of the paths a failed create() reported as invalid, in sorted order.
const invalidPaths = async (promise) => {
  const err = await promise.then(
    () => null,
    (e) => e
  );
  return Object.keys(err?.errors || {}).sort();
};

beforeAll(async () => {
  await connectTestDb();
  ({ ConsultationSession, ConsultationConsent, ConsultationRecord } = require('../models'));
  // Unique indexes are built asynchronously; wait so duplicate-key tests are reliable.
  await Promise.all([ConsultationSession.init(), ConsultationConsent.init(), ConsultationRecord.init()]);
});

afterEach(async () => {
  await clearTestDb();
});

afterAll(async () => {
  await disconnectTestDb();
});

describe('ConsultationSession', () => {
  test('requires patientId and dieticianId', async () => {
    expect(await invalidPaths(ConsultationSession.create({}))).toEqual(['dieticianId', 'patientId']);
  });

  test('defaults to an open session scheduled now', async () => {
    const before = Date.now();
    const session = await ConsultationSession.create({ patientId: oid(), dieticianId: oid() });
    expect(session.status).toBe('open');
    expect(session.scheduledAt.getTime()).toBeGreaterThanOrEqual(before);
  });

  test('rejects an unknown status', async () => {
    await expect(
      ConsultationSession.create({ patientId: oid(), dieticianId: oid(), status: 'paused' })
    ).rejects.toThrow(/status/);
  });
});

describe('ConsultationConsent', () => {
  test('requires sessionId, patientId, aiConsent and textVersion', async () => {
    expect(await invalidPaths(ConsultationConsent.create({}))).toEqual([
      'aiConsent',
      'patientId',
      'sessionId',
      'textVersion',
    ]);
  });

  test('defaults withdrawnAt to null and stamps the time', async () => {
    const consent = await ConsultationConsent.create({
      sessionId: oid(),
      patientId: oid(),
      aiConsent: true,
      textVersion: 'v1-draft',
    });
    expect(consent.withdrawnAt).toBeNull();
    expect(consent.at).toBeInstanceOf(Date);
  });
});

describe('ConsultationRecord', () => {
  const base = () => ({
    sessionId: oid(),
    consultSessionId: 'consult-session-1',
    patientId: oid(),
    dieticianId: oid(),
  });

  test('requires sessionId, consultSessionId, patientId and dieticianId', async () => {
    expect(await invalidPaths(ConsultationRecord.create({}))).toEqual([
      'consultSessionId',
      'dieticianId',
      'patientId',
      'sessionId',
    ]);
  });

  test('defaults to an unconfirmed draft with no fields', async () => {
    const record = await ConsultationRecord.create(base());
    expect(record.state).toBe('draft');
    expect(record.final).toBe(false);
    expect(record.aiConsent).toBe(false);
    expect(record.fields).toHaveLength(0);
    expect(record.unconfirmedFields).toHaveLength(0);
  });

  test('consultSessionId is unique', async () => {
    await ConsultationRecord.create(base());
    await expect(ConsultationRecord.create({ ...base() })).rejects.toThrow(/duplicate key|E11000/);
  });

  test('sessionId is not unique: one room can hold several consult sessions', async () => {
    const first = base();
    await ConsultationRecord.create(first);
    await ConsultationRecord.create({ ...base(), sessionId: first.sessionId, consultSessionId: 'other' });
    expect(await ConsultationRecord.countDocuments({ sessionId: first.sessionId })).toBe(2);
  });

  test('rejects a field with an unknown status', async () => {
    await expect(
      ConsultationRecord.create({ ...base(), fields: [{ key: 'age', status: 'maybe' }] })
    ).rejects.toThrow(/status/);
  });

  describe('warnIfStaleSessionIdIndex', () => {
    const sessionIdIndexes = async () =>
      (await ConsultationRecord.collection.indexes()).filter((i) => i.key.sessionId === 1);

    afterEach(async () => {
      // Back to the declared (plain) index for the other tests.
      for (const idx of await sessionIdIndexes()) await ConsultationRecord.collection.dropIndex(idx.name);
      await ConsultationRecord.collection.createIndex({ sessionId: 1 });
      jest.restoreAllMocks();
    });

    test('warns once about a leftover unique sessionId index and drops nothing', async () => {
      const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
      await ConsultationRecord.collection.dropIndex('sessionId_1');
      await ConsultationRecord.collection.createIndex({ sessionId: 1 }, { unique: true });

      await ConsultationRecord.warnIfStaleSessionIdIndex();

      expect(warn).toHaveBeenCalledTimes(1);
      expect(warn.mock.calls[0][0]).toContain('sessionId_1');
      expect(warn.mock.calls[0][0]).toContain('dropIndex');
      const [stale] = await sessionIdIndexes();
      expect(stale.unique).toBe(true);
    });

    test('is silent when the sessionId index is not unique', async () => {
      const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});

      await ConsultationRecord.warnIfStaleSessionIdIndex();

      expect(warn).not.toHaveBeenCalled();
    });

    test('never throws when the index lookup fails', async () => {
      jest.spyOn(ConsultationRecord.collection, 'indexes').mockRejectedValueOnce(new Error('down'));

      await expect(ConsultationRecord.warnIfStaleSessionIdIndex()).resolves.toBeUndefined();
    });
  });

  test('has an index on patientId and createdAt', async () => {
    const indexes = await ConsultationRecord.collection.indexes();
    expect(indexes.some((i) => i.key.patientId === 1 && i.key.createdAt === -1)).toBe(true);
  });
});
