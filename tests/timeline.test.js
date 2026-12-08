const { connectTestDb, disconnectTestDb, clearTestDb } = require('./helpers/testDb');

jest.mock('../utils/supabaseAuth');
const { registerTestToken, clearTestTokens } = require('../utils/supabaseAuth');

let request, app;
let createPatient, createDietician;
let Goal, Milestone, MilestoneTask, CheckIn, Notification, Nudge;
let seedGoalTimeline;

beforeAll(async () => {
  await connectTestDb();
  request = require('supertest');
  app = require('../config/createApp')();
  ({ createPatient, createDietician } = require('./helpers/factories'));
  ({ Goal, Milestone, MilestoneTask, CheckIn, Notification, Nudge } = require('../models'));
  ({ seedGoalTimeline } = require('../utils/seedGoalTimeline'));
});

afterEach(async () => {
  clearTestTokens();
  await clearTestDb();
});

afterAll(async () => {
  await disconnectTestDb();
});

// The seeded plan runs from 7 days ago to 20 days ahead, so it always
// straddles today: the timeline's from/to windows (up to -30/+30 days) always
// contain the days seeded relative to today, whatever date the suite runs on.
// Dates use UTC arithmetic so month and year boundaries need no special case.
const now = new Date();
const todayUtc = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
const daysFromToday = (n) => new Date(todayUtc + n * 24 * 60 * 60 * 1000);

async function seedPatientWithGoal(dietician) {
  const patient = await createPatient({
    healthProfile: { bmi: 22, weightIndex: 0, weight: 74, targetWeight: '64' },
  });
  const { DietPlan } = require('../models');
  const startDate = daysFromToday(-7);
  const endDate = daysFromToday(20);
  const plan = await DietPlan.create({
    patientId: patient._id,
    dieticianId: dietician._id,
    status: 'Active',
    startDate,
    endDate,
    // weekSchedule (not the top-level startDate/endDate) is what
    // seedGoalTimeline actually resolves dates from - see
    // utils/trackingBuckets.js's resolvePlanStartDate/EndDate.
    weekSchedule: [{ week: 1, startDate, endDate }],
  });
  const goal = await seedGoalTimeline(plan);
  return { patient, goal };
}

describe('GET /api/patient/timeline', () => {
  test('401s without a token', async () => {
    const res = await request(app).get('/api/patient/timeline');
    expect(res.status).toBe(401);
  });

  test("returns null goal/stats for a patient with no active goal", async () => {
    const patient = await createPatient();
    registerTestToken('patient-token', patient._id);

    const res = await request(app)
      .get('/api/patient/timeline')
      .set('Authorization', 'Bearer patient-token');

    expect(res.status).toBe(200);
    expect(res.body.data.goal).toBeNull();
    expect(res.body.data.milestones).toEqual([]);
  });

  test('returns goal + milestones + tasks for a seeded patient', async () => {
    const dietician = await createDietician();
    const { patient } = await seedPatientWithGoal(dietician);
    registerTestToken('patient-token', patient._id);

    const res = await request(app)
      .get('/api/patient/timeline?from=-2&to=2')
      .set('Authorization', 'Bearer patient-token');

    expect(res.status).toBe(200);
    expect(res.body.data.goal.targetValue).toBe(64);
    expect(res.body.data.milestones.length).toBeGreaterThan(0);
    const daily = res.body.data.milestones.find((m) => m.type === 'daily');
    expect(daily.tasks.length).toBe(11);
    expect(daily.tasks[0]).toHaveProperty('done');
    expect(daily.tasks[0]).toHaveProperty('linked');
  });

  test('marks a meal-linked task done from a real MealLog entry, not a check-in', async () => {
    const dietician = await createDietician();
    const { patient } = await seedPatientWithGoal(dietician);
    registerTestToken('patient-token', patient._id);

    const { MealLog } = require('../models');
    const date = daysFromToday(-1);
    await MealLog.create({
      patientId: patient._id,
      date,
      meals: [{ mealType: 'Breakfast', servingTime: 'Breakfast', caloriesConsumed: 320 }],
    });

    const res = await request(app)
      .get('/api/patient/timeline?from=-30&to=30')
      .set('Authorization', 'Bearer patient-token');

    const daily = res.body.data.milestones.find(
      (m) => m.type === 'daily' && m.date.startsWith(date.toISOString().slice(0, 10))
    );
    const breakfastTask = daily.tasks.find((t) => t.title === 'Breakfast');
    expect(breakfastTask.linked).toBe(true);
    expect(breakfastTask.done).toBe(true);
    expect(breakfastTask.loggedNote).toBe('320 kcal');

    const supplementsTask = daily.tasks.find((t) => t.title === 'Supplements');
    expect(supplementsTask.linked).toBe(true);
    expect(supplementsTask.done).toBe(false);
  });

  test('marks Supplements done from a real SupplementLog entry', async () => {
    const dietician = await createDietician();
    const { patient } = await seedPatientWithGoal(dietician);
    registerTestToken('patient-token', patient._id);

    const { SupplementLog } = require('../models');
    const date = daysFromToday(-1).toISOString().slice(0, 10);
    await SupplementLog.create({
      patientId: patient._id,
      date,
      supplementId: 'vitamin-d',
      servingTime: 'Breakfast',
    });

    const res = await request(app)
      .get('/api/patient/timeline?from=-30&to=30')
      .set('Authorization', 'Bearer patient-token');

    const daily = res.body.data.milestones.find(
      (m) => m.type === 'daily' && m.date.startsWith(date)
    );
    const supplementsTask = daily.tasks.find((t) => t.title === 'Supplements');
    expect(supplementsTask.done).toBe(true);
    expect(supplementsTask.linked).toBe(true);
    expect(supplementsTask.loggedNote).toBe('1 logged');
  });

  test('Water Intake task carries a progress fraction from real WaterLog data', async () => {
    const dietician = await createDietician();
    const { patient } = await seedPatientWithGoal(dietician);
    registerTestToken('patient-token', patient._id);

    const { WaterLog } = require('../models');
    const date = daysFromToday(-1).toISOString().slice(0, 10);
    await WaterLog.create({
      patientId: patient._id,
      date,
      goal: 2500,
      totalAmount: 1250,
      entries: [{ amount: 1250, time: '10:00' }],
    });

    const res = await request(app)
      .get('/api/patient/timeline?from=-30&to=30')
      .set('Authorization', 'Bearer patient-token');

    const daily = res.body.data.milestones.find(
      (m) => m.type === 'daily' && m.date.startsWith(date)
    );
    const waterTask = daily.tasks.find((t) => t.title === 'Water Intake');
    expect(waterTask.linked).toBe(true);
    expect(waterTask.done).toBe(false);
    expect(waterTask.progress).toBeCloseTo(0.5);
    expect(waterTask.loggedNote).toBe('1.3/2.5 L');
  });

  test('Water Intake is done once the total reaches the goal', async () => {
    const dietician = await createDietician();
    const { patient } = await seedPatientWithGoal(dietician);
    registerTestToken('patient-token', patient._id);

    const { WaterLog } = require('../models');
    const date = daysFromToday(-1).toISOString().slice(0, 10);
    await WaterLog.create({
      patientId: patient._id,
      date,
      goal: 2500,
      totalAmount: 2600,
      entries: [{ amount: 2600, time: '18:00' }],
    });

    const res = await request(app)
      .get('/api/patient/timeline?from=-30&to=30')
      .set('Authorization', 'Bearer patient-token');

    const daily = res.body.data.milestones.find(
      (m) => m.type === 'daily' && m.date.startsWith(date)
    );
    const waterTask = daily.tasks.find((t) => t.title === 'Water Intake');
    expect(waterTask.done).toBe(true);
    expect(waterTask.progress).toBe(1);
  });
});

describe('GET /api/patient/timeline/days/:date/logs', () => {
  test("returns this patient's own logged meals and weight for the date", async () => {
    const dietician = await createDietician();
    const { patient } = await seedPatientWithGoal(dietician);
    registerTestToken('patient-token', patient._id);

    const { MealLog, Progress } = require('../models');
    const date = new Date('2026-07-28T00:00:00.000Z');
    await MealLog.create({
      patientId: patient._id,
      date,
      meals: [{ mealType: 'Breakfast', servingTime: 'Breakfast', caloriesConsumed: 350 }],
    });
    await Progress.create({ patientId: patient._id, date, weight: 73 });

    const res = await request(app)
      .get('/api/patient/timeline/days/2026-07-28/logs')
      .set('Authorization', 'Bearer patient-token');

    expect(res.status).toBe(200);
    expect(res.body.data.meals).toHaveLength(1);
    expect(res.body.data.meals[0].mealType).toBe('Breakfast');
    expect(res.body.data.progress).toHaveLength(1);
    expect(res.body.data.progress[0].weight).toBe(73);
  });

  test('400s on an invalid date', async () => {
    const patient = await createPatient();
    registerTestToken('patient-token', patient._id);

    const res = await request(app)
      .get('/api/patient/timeline/days/not-a-date/logs')
      .set('Authorization', 'Bearer patient-token');

    expect(res.status).toBe(400);
  });
});

describe('POST /api/patient/check-ins + DELETE /check-ins/today/:taskId', () => {
  test('checks in a task, reflects done:true afterward, then uncheck reverts it', async () => {
    const dietician = await createDietician();
    const { patient, goal } = await seedPatientWithGoal(dietician);
    registerTestToken('patient-token', patient._id);

    const todayMilestone = await Milestone.findOne({
      goalId: goal._id,
      type: 'daily',
      date: { $lte: new Date() },
    }).sort({ date: -1 });
    // Supplements is the only daily task still manually checked off - every
    // other one is meal-linked (see MEAL_LINKED_TASK_TITLES) and rejects a
    // manual check-in outright.
    const task = await MilestoneTask.findOne({ milestoneId: todayMilestone._id, title: 'Supplements' });

    const checkInRes = await request(app)
      .post('/api/patient/check-ins')
      .set('Authorization', 'Bearer patient-token')
      .send({ taskId: task._id.toString(), milestoneId: todayMilestone._id.toString() });

    expect(checkInRes.status).toBe(201);
    expect(await CheckIn.countDocuments({ taskId: task._id })).toBe(1);

    // Re-posting the same check-in today should not error or duplicate.
    const secondRes = await request(app)
      .post('/api/patient/check-ins')
      .set('Authorization', 'Bearer patient-token')
      .send({ taskId: task._id.toString(), milestoneId: todayMilestone._id.toString() });
    expect(secondRes.status).toBe(201);
    expect(await CheckIn.countDocuments({ taskId: task._id })).toBe(1);

    const deleteRes = await request(app)
      .delete(`/api/patient/check-ins/today/${task._id}`)
      .set('Authorization', 'Bearer patient-token');
    expect(deleteRes.status).toBe(200);
    expect(await CheckIn.countDocuments({ taskId: task._id })).toBe(0);
  });

  test('400s trying to manually check in a meal-linked task', async () => {
    const dietician = await createDietician();
    const { patient, goal } = await seedPatientWithGoal(dietician);
    registerTestToken('patient-token', patient._id);

    const todayMilestone = await Milestone.findOne({
      goalId: goal._id,
      type: 'daily',
      date: { $lte: new Date() },
    }).sort({ date: -1 });
    const linkedTask = await MilestoneTask.findOne({ milestoneId: todayMilestone._id, title: 'Breakfast' });

    const res = await request(app)
      .post('/api/patient/check-ins')
      .set('Authorization', 'Bearer patient-token')
      .send({ taskId: linkedTask._id.toString(), milestoneId: todayMilestone._id.toString() });

    expect(res.status).toBe(400);
  });

  test('400s trying to manually check in Water Intake', async () => {
    const dietician = await createDietician();
    const { patient, goal } = await seedPatientWithGoal(dietician);
    registerTestToken('patient-token', patient._id);

    const todayMilestone = await Milestone.findOne({
      goalId: goal._id,
      type: 'daily',
      date: { $lte: new Date() },
    }).sort({ date: -1 });
    const waterTask = await MilestoneTask.findOne({
      milestoneId: todayMilestone._id,
      title: 'Water Intake',
    });

    const res = await request(app)
      .post('/api/patient/check-ins')
      .set('Authorization', 'Bearer patient-token')
      .send({ taskId: waterTask._id.toString(), milestoneId: todayMilestone._id.toString() });

    expect(res.status).toBe(400);
  });

  test("403s when trying to check in on another patient's task", async () => {
    const dietician = await createDietician();
    const { goal } = await seedPatientWithGoal(dietician);
    const otherPatient = await createPatient();
    registerTestToken('other-token', otherPatient._id);

    const someMilestone = await Milestone.findOne({ goalId: goal._id, type: 'daily' });
    const someTask = await MilestoneTask.findOne({ milestoneId: someMilestone._id });

    const res = await request(app)
      .post('/api/patient/check-ins')
      .set('Authorization', 'Bearer other-token')
      .send({ taskId: someTask._id.toString(), milestoneId: someMilestone._id.toString() });

    expect(res.status).toBe(403);
  });
});

describe('GET /api/dietician/patients/:patientId/timeline', () => {
  test("403s when patient isn't this dietician's own", async () => {
    const dietician = await createDietician();
    const otherDietician = await createDietician();
    const { patient } = await seedPatientWithGoal(dietician);
    registerTestToken('other-dietician-token', otherDietician._id);

    const res = await request(app)
      .get(`/api/dietician/patients/${patient._id}/timeline`)
      .set('Authorization', 'Bearer other-dietician-token');

    expect(res.status).toBe(404);
  });

  test('returns the timeline for the assigned dietician', async () => {
    const dietician = await createDietician();
    const { patient } = await seedPatientWithGoal(dietician);
    registerTestToken('dietician-token', dietician._id);

    const res = await request(app)
      .get(`/api/dietician/patients/${patient._id}/timeline`)
      .set('Authorization', 'Bearer dietician-token');

    expect(res.status).toBe(200);
    expect(res.body.data.goal.targetValue).toBe(64);
  });
});

describe('POST /api/dietician/nudges', () => {
  test('creates a Nudge + Notification for the assigned patient', async () => {
    const dietician = await createDietician();
    const { patient } = await seedPatientWithGoal(dietician);
    registerTestToken('dietician-token', dietician._id);

    const res = await request(app)
      .post('/api/dietician/nudges')
      .set('Authorization', 'Bearer dietician-token')
      .send({ userId: patient._id.toString(), message: "Time to log today's meals" });

    expect(res.status).toBe(201);
    expect(await Nudge.countDocuments({ patientId: patient._id })).toBe(1);
    const notification = await Notification.findOne({ userId: patient._id });
    expect(notification.type).toBe('milestone');
    expect(notification.message).toBe("Time to log today's meals");
  });
});

describe('POST /api/dietician/milestones + PUT /:id', () => {
  test('adds a custom milestone with tasks, then edits it', async () => {
    const dietician = await createDietician();
    const { patient, goal } = await seedPatientWithGoal(dietician);
    registerTestToken('dietician-token', dietician._id);

    const createRes = await request(app)
      .post('/api/dietician/milestones')
      .set('Authorization', 'Bearer dietician-token')
      .send({
        userId: patient._id.toString(),
        type: 'weekly',
        date: '2026-08-03',
        title: 'Week 32',
        subtitle: 'Focus: protein',
        tasks: [{ title: 'Log 6/7 days', metric: '6 days', icon: 'restaurant' }],
      });

    expect(createRes.status).toBe(201);
    const milestoneId = createRes.body.data.milestone._id;
    expect(await MilestoneTask.countDocuments({ milestoneId })).toBe(1);

    const updateRes = await request(app)
      .put(`/api/dietician/milestones/${milestoneId}`)
      .set('Authorization', 'Bearer dietician-token')
      .send({ title: 'Week 32 (updated)' });

    expect(updateRes.status).toBe(200);
    expect(updateRes.body.data.milestone.title).toBe('Week 32 (updated)');

    const finalGoal = await Goal.findById(goal._id);
    expect(finalGoal).toBeTruthy();
  });
});
