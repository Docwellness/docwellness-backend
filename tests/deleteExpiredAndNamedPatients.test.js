/**
 * scripts/delete-expired-and-named-patients.js: selection and erase behaviour.
 * Real in-memory MongoDB; Supabase is never called (patients have no supabaseUserId).
 */
const { connectTestDb, disconnectTestDb, clearTestDb } = require('./helpers/testDb');

let createPatient, createDietician, createDietPlanRequest;
let User, DietPlanRequest, DietPlan, Appointment;
let script, deps, erasePatientCompletely;
const DAY = 86400_000;
const iso = (offsetDays) => new Date(Date.now() + offsetDays * DAY);

beforeAll(async () => {
  await connectTestDb();
  ({ createPatient, createDietician, createDietPlanRequest } = require('./helpers/factories'));
  ({ User, DietPlanRequest, DietPlan, Appointment } = require('../models'));
  script = require('../scripts/delete-expired-and-named-patients');
  ({ erasePatientCompletely } = require('../utils/patientDataDeletion'));
  deps = {
    User,
    DietPlanRequest,
    DietPlan,
    computeStage: require('../utils/patientJourney').computeStage,
    loadPlanEndDays: require('../utils/planEnd').loadPlanEndDays,
  };
});
afterEach(async () => {
  await clearTestDb();
});
afterAll(async () => {
  await disconnectTestDb();
});

async function expiredPatient(name, email) {
  const dietician = await createDietician();
  const patient = await createPatient({ email });
  await User.updateOne({ _id: patient._id }, { $set: { 'profile.fullName': name } });
  const dpr = await createDietPlanRequest(patient, dietician, {
    status: 'Paid',
    hasActivePlan: true,
    subscriptionExpiresAt: iso(1),
  });
  await DietPlan.create({
    patientId: patient._id,
    dieticianId: dietician._id,
    status: 'Active',
    startDate: iso(-28),
    request: dpr._id,
    weekSchedule: [{ week: 1, startDate: iso(-28), endDate: iso(-8) }],
  });
  return patient;
}

describe('parseArgs', () => {
  it('refuses a bare run and unknown flags', () => {
    expect(script.parseArgs([]).error).toMatch(/Nothing selected/);
    expect(script.parseArgs(['--all']).error).toMatch(/Unknown argument/);
    expect(script.parseArgs(['--email']).error).toMatch(/full email/);
    expect(script.parseArgs(['--email', 'nope']).error).toMatch(/full email/);
  });

  it('is a dry run unless --execute is given, and lower-cases emails', () => {
    const o = script.parseArgs(['--expired', '--email', 'A@B.com', '--email', 'c@d.com']);
    expect(o.error).toBeNull();
    expect(o.execute).toBe(false);
    expect(o.emails).toEqual(['a@b.com', 'c@d.com']);
    expect(script.parseArgs(['--expired', '--execute']).execute).toBe(true);
  });
});

describe('selectTargets', () => {
  it('selects expired patients and an exact email, and nobody else', async () => {
    const gone = await expiredPatient('Old One', 'old@example.com');
    const named = await createPatient({ email: 'named@example.com' });
    const keeper = await createPatient({ email: 'keeper@example.com' });
    const dietician = await createDietician();

    const { targets, missingEmails } = await script.selectTargets(
      { expired: true, emails: ['NAMED@example.com', 'ghost@example.com'] },
      deps
    );
    const ids = targets.map((t) => String(t.user._id)).sort();
    expect(ids).toEqual([String(gone._id), String(named._id)].sort());
    expect(ids).not.toContain(String(keeper._id));
    expect(ids).not.toContain(String(dietician._id));
    expect(missingEmails).toEqual(['ghost@example.com']);
  });

  it('does not match an email by substring and never selects a dietician', async () => {
    await createPatient({ email: 'bhuva.live@gmail.com' });
    const dietician = await createDietician();
    const { targets } = await script.selectTargets({ expired: false, emails: ['bhuva@gmail.com'] }, deps);
    expect(targets).toHaveLength(0);
    const byDieticianEmail = await script.selectTargets({ expired: false, emails: [dietician.email] }, deps);
    expect(byDieticianEmail.targets).toHaveLength(0);
  });

  it('with --expired only, leaves active and no-request patients alone', async () => {
    await createPatient({ email: 'fresh@example.com' });
    const { targets } = await script.selectTargets({ expired: true, emails: [] }, deps);
    expect(targets).toHaveLength(0);
  });
});

describe('erase', () => {
  it('removes the selected patient, its appointment and request, and leaves others', async () => {
    const victim = await expiredPatient('Victim', 'victim@example.com');
    const other = await expiredPatient('Other', 'other@example.com');
    const dietician = await createDietician();
    await Appointment.create({
      patientId: victim._id,
      dieticianId: dietician._id,
      startsAt: iso(2),
      endsAt: new Date(iso(2).getTime() + 30 * 60000),
      status: 'requested',
      slotKey: `${dietician._id}:${iso(2).toISOString()}`,
    });

    const { targets } = await script.selectTargets({ expired: false, emails: ['victim@example.com'] }, deps);
    expect(targets).toHaveLength(1);
    await erasePatientCompletely(targets[0].user, { deleteSupabase: false });

    expect(await User.findById(victim._id)).toBeNull();
    expect(await Appointment.countDocuments({ patientId: victim._id })).toBe(0);
    expect(await DietPlanRequest.countDocuments({ patient: victim._id })).toBe(0);
    expect(await User.findById(other._id)).not.toBeNull();
    expect(await DietPlanRequest.countDocuments({ patient: other._id })).toBe(1);
    expect(await User.findById(dietician._id)).not.toBeNull();
  });
});

describe('maskEmail', () => {
  it('hides all but the first character of the local part', () => {
    expect(script.maskEmail('bhuva.live@gmail.com')).toBe('b*********@gmail.com');
  });
});
