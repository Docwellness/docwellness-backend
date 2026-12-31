const { connectTestDb, disconnectTestDb, clearTestDb } = require('./helpers/testDb');

let Appointment, Notification;
let createPatient, createDietician;

beforeAll(async () => {
  await connectTestDb();
  ({ Appointment, Notification } = require('../models'));
  ({ createPatient, createDietician } = require('./helpers/factories'));
  await Appointment.init();
});

afterEach(clearTestDb);
afterAll(disconnectTestDb);

const STARTS_AT = new Date('2026-06-02T04:30:00Z');

async function newAppointment(patient, dietician, overrides = {}) {
  return {
    patientId: patient._id,
    dieticianId: dietician._id,
    startsAt: STARTS_AT,
    slotKey: Appointment.slotKeyFor(dietician._id, STARTS_AT),
    ...overrides,
  };
}

describe('Appointment', () => {
  test('defaults to a requested 30-minute appointment with no canceller', async () => {
    const [patient, dietician] = [await createPatient(), await createDietician()];

    const appt = await Appointment.create(await newAppointment(patient, dietician));

    expect(appt.status).toBe('requested');
    expect(appt.durationMin).toBe(30);
    expect(appt.cancelledBy).toBeNull();
    expect(appt.reminderSentAt).toBeNull();
  });

  test('two active appointments with the same slotKey are rejected with a duplicate-key error', async () => {
    const dietician = await createDietician();
    const [first, second] = [await createPatient(), await createPatient()];
    await Appointment.create(await newAppointment(first, dietician));

    await expect(Appointment.create(await newAppointment(second, dietician))).rejects.toMatchObject({
      code: 11000,
    });
  });

  test('a cancelled appointment with slotKey unset does not block a new one', async () => {
    const dietician = await createDietician();
    const [first, second] = [await createPatient(), await createPatient()];
    const cancelled = await Appointment.create(await newAppointment(first, dietician));
    await Appointment.updateOne(
      { _id: cancelled._id },
      { $set: { status: 'cancelled', cancelledBy: 'patient' }, $unset: { slotKey: 1 } }
    );

    await expect(Appointment.create(await newAppointment(second, dietician))).resolves.toBeDefined();
  });

  test('two cancelled appointments without a slotKey coexist (sparse index)', async () => {
    const dietician = await createDietician();
    const patient = await createPatient();
    const base = { patientId: patient._id, dieticianId: dietician._id, startsAt: STARTS_AT, status: 'cancelled' };

    await Appointment.create(base);
    await expect(Appointment.create(base)).resolves.toBeDefined();
  });

  test('the same time with a different dietician is a different slot', async () => {
    const [d1, d2] = [await createDietician(), await createDietician()];
    const [p1, p2] = [await createPatient(), await createPatient()];
    await Appointment.create(await newAppointment(p1, d1));

    await expect(Appointment.create(await newAppointment(p2, d2))).resolves.toBeDefined();
  });
});

describe('Notification type appointment', () => {
  test('is accepted by the enum', async () => {
    const patient = await createPatient();

    const note = await Notification.create({
      userId: patient._id,
      title: 'Appointment',
      message: 'Generic text',
      type: 'appointment',
    });

    expect(note.type).toBe('appointment');
  });
});
