const mongoose = require('mongoose');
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
  await models.Appointment.init();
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

describe('appointment deletion category', () => {
  const STARTS_AT = new Date('2026-06-02T04:30:00Z');
  const appointmentCount = (patient) => models.Appointment.countDocuments({ patientId: patient._id });

  // One appointment per patient, with the real slotKey so freeing the slot is observable.
  async function seedAppointments() {
    const dietician = await createDietician();
    const patient = await createPatient();
    const bystander = await createPatient();
    await models.Appointment.create({
      patientId: patient._id,
      dieticianId: dietician._id,
      startsAt: STARTS_AT,
      slotKey: models.Appointment.slotKeyFor(dietician._id, STARTS_AT),
    });
    await models.Appointment.create({
      patientId: bystander._id,
      dieticianId: dietician._id,
      startsAt: new Date('2026-06-02T05:00:00Z'),
      slotKey: models.Appointment.slotKeyFor(dietician._id, '2026-06-02T05:00:00Z'),
    });
    return { dietician, patient, bystander };
  }

  test('is a listed, non-account-only category labelled Appointments', () => {
    expect(deletion.CATEGORY_KEYS).toContain('appointment');
    expect(deletion.ACCOUNT_ONLY_KEYS).not.toContain('appointment');
    expect(deletion.PATIENT_DATA_CATEGORIES.find((c) => c.key === 'appointment').label).toBe('Appointments');
  });

  test('full erase removes the patient appointments, frees the slot and leaves others alone', async () => {
    const { dietician, patient, bystander } = await seedAppointments();

    const result = await deletion.erasePatientCompletely(patient, { deleteSupabase: false });

    expect(result.appointments).toBe(1);
    expect(await appointmentCount(patient)).toBe(0);
    expect(await appointmentCount(bystander)).toBe(1);
    const next = await createPatient();
    await expect(
      models.Appointment.create({
        patientId: next._id,
        dieticianId: dietician._id,
        startsAt: STARTS_AT,
        slotKey: models.Appointment.slotKeyFor(dietician._id, STARTS_AT),
      })
    ).resolves.toBeDefined();
  });

  test('selective delete of only appointment leaves other data and account status untouched', async () => {
    const { patient } = await seedAppointments();
    await models.MealLog.create({ patientId: patient._id, date: new Date(), dayKey: '2026-09-01', meals: [] });
    await models.User.updateOne(
      { _id: patient._id },
      { $set: { 'status.patientConsented': true, 'status.firstConsultationId': new mongoose.Types.ObjectId() } }
    );
    const before = (await models.User.findById(patient._id).lean()).status;

    const deleted = await deletion.deletePatientData([patient._id], ['appointment'], { execute: true });

    expect(deleted).toEqual({ appointments: 1 });
    expect(await appointmentCount(patient)).toBe(0);
    expect(await models.MealLog.countDocuments({ patientId: patient._id })).toBe(1);
    expect((await models.User.findById(patient._id).lean()).status).toEqual(before);
  });

  test('dry run counts the appointment and deletes nothing', async () => {
    const { patient } = await seedAppointments();

    const preview = await deletion.deletePatientData([patient._id], ['appointment']);
    const totals = await deletion.countPatientData([patient._id], ['appointment']);

    expect(preview).toEqual({ appointments: 1 });
    expect(totals).toEqual({ appointments: 1 });
    expect(await appointmentCount(patient)).toBe(1);
  });
});
