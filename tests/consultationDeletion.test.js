const { connectTestDb, disconnectTestDb, clearTestDb } = require('./helpers/testDb');

jest.mock('../utils/supabaseAuth');

let createPatient, createDietician;
let models;
let deletion;

beforeAll(async () => {
  await connectTestDb();
  ({ createPatient, createDietician } = require('./helpers/factories'));
  models = require('../models');
  deletion = require('../utils/patientDataDeletion');
});

afterEach(async () => {
  await clearTestDb();
});

afterAll(async () => {
  await disconnectTestDb();
});

// One session, consent row and record for `patient`.
async function seedConsultation(patient, dietician) {
  const session = await models.ConsultationSession.create({
    patientId: patient._id,
    dieticianId: dietician._id,
  });
  await models.ConsultationConsent.create({
    sessionId: session._id,
    patientId: patient._id,
    aiConsent: true,
    textVersion: 'v1-draft',
  });
  await models.ConsultationRecord.create({
    sessionId: session._id,
    consultSessionId: `consult-${session._id}`,
    patientId: patient._id,
    dieticianId: dietician._id,
  });
}

const counts = async (patient) => ({
  sessions: await models.ConsultationSession.countDocuments({ patientId: patient._id }),
  consents: await models.ConsultationConsent.countDocuments({ patientId: patient._id }),
  records: await models.ConsultationRecord.countDocuments({ patientId: patient._id }),
});

async function seedTwoPatients() {
  const dietician = await createDietician();
  const patient = await createPatient();
  const bystander = await createPatient();
  await seedConsultation(patient, dietician);
  await seedConsultation(bystander, dietician);
  return { dietician, patient, bystander };
}

describe('consultationRecord deletion category', () => {
  test('is a listed, non-account-only category', () => {
    expect(deletion.CATEGORY_KEYS).toContain('consultationRecord');
    expect(deletion.ACCOUNT_ONLY_KEYS).not.toContain('consultationRecord');
    expect(
      deletion.PATIENT_DATA_CATEGORIES.find((c) => c.key === 'consultationRecord').label
    ).toBe('Video consultation notes and sessions');
  });

  test('full erase removes sessions, consents and records, and no one elses', async () => {
    const { patient, bystander } = await seedTwoPatients();

    const result = await deletion.erasePatientCompletely(patient, { deleteSupabase: false });

    expect(await counts(patient)).toEqual({ sessions: 0, consents: 0, records: 0 });
    expect(await counts(bystander)).toEqual({ sessions: 1, consents: 1, records: 1 });
    expect(result).toMatchObject({
      consultationsessions: 1,
      consultationconsents: 1,
      consultationrecords: 1,
    });
  });

  test('selective delete removes only the three consultation collections', async () => {
    const { patient, bystander } = await seedTwoPatients();
    await models.MealLog.create({ patientId: patient._id, date: new Date(), dayKey: '2026-09-01', meals: [] });

    const deleted = await deletion.deletePatientData([patient._id], ['consultationRecord'], {
      execute: true,
    });

    expect(deleted).toEqual({
      consultationrecords: 1,
      consultationconsents: 1,
      consultationsessions: 1,
    });
    expect(await counts(patient)).toEqual({ sessions: 0, consents: 0, records: 0 });
    expect(await counts(bystander)).toEqual({ sessions: 1, consents: 1, records: 1 });
    expect(await models.MealLog.countDocuments({ patientId: patient._id })).toBe(1);
    expect(await models.User.findById(patient._id)).not.toBeNull();
  });

  test('deletes the sessions before the records, so a late webhook write is caught by its session check', async () => {
    const { patient } = await seedTwoPatients();
    const order = [];
    const spies = [
      ['sessions', models.ConsultationSession],
      ['consents', models.ConsultationConsent],
      ['records', models.ConsultationRecord],
    ].map(([name, Model]) => {
      const original = Model.deleteMany.bind(Model);
      return jest.spyOn(Model, 'deleteMany').mockImplementation((...args) => {
        order.push(name);
        return original(...args);
      });
    });

    try {
      await deletion.deletePatientData([patient._id], ['consultationRecord'], { execute: true });
    } finally {
      spies.forEach((spy) => spy.mockRestore());
    }

    expect(order.indexOf('sessions')).toBeLessThan(order.indexOf('records'));
    expect(order).toHaveLength(3);
  });

  test('count mode counts them and deletes nothing', async () => {
    const { patient } = await seedTwoPatients();

    const totals = await deletion.countPatientData([patient._id], ['consultationRecord']);

    expect(totals).toEqual({
      consultationrecords: 1,
      consultationconsents: 1,
      consultationsessions: 1,
    });
    expect(await counts(patient)).toEqual({ sessions: 1, consents: 1, records: 1 });
  });

  test('deletePatientData without execute only counts', async () => {
    const { patient } = await seedTwoPatients();

    const preview = await deletion.deletePatientData([patient._id], ['consultationRecord']);

    expect(preview.consultationrecords).toBe(1);
    expect(await counts(patient)).toEqual({ sessions: 1, consents: 1, records: 1 });
  });
});
