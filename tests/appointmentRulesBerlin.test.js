// The default clinic: Europe/Berlin, open 10:00-16:00 on the wall clock, CET in
// winter and CEST in summer. Nothing here sets the zone or hours.
delete process.env.APPOINTMENT_TIMEZONE;
delete process.env.APPOINTMENT_CLOSE_MIN;
delete process.env.APPOINTMENT_OPEN_MIN;

const {
  getRules,
  isOfferedSlot,
  slotsForDate,
  clinicDayKey,
  clinicDayBounds,
  clinicMidnight,
  clinicTimeLabel,
  clinicZoneLabel,
} = require('../utils/appointmentRules');

// Monday 2026-01-05, well before any slot below.
const WINTER_NOW = new Date('2026-01-05T06:00:00Z');
const SUMMER_NOW = new Date('2026-06-01T06:00:00Z');

describe('the default clinic', () => {
  test('is Europe/Berlin, 10:00 to 16:00, Monday to Saturday', () => {
    const rules = getRules();
    expect(rules.timezone).toBe('Europe/Berlin');
    expect(rules.openMin).toBe(600);
    expect(rules.closeMin).toBe(960);
    expect(rules.days).toEqual([1, 2, 3, 4, 5, 6]);
  });

  test('falls back to Berlin for a zone name that does not exist', () => {
    process.env.APPOINTMENT_TIMEZONE = 'Not/AZone';
    try {
      expect(getRules().timezone).toBe('Europe/Berlin');
    } finally {
      delete process.env.APPOINTMENT_TIMEZONE;
    }
  });
});

describe('slots in winter (CET, UTC+1)', () => {
  test('run 10:00 to 15:30, twelve of them, as 09:00Z to 14:30Z', () => {
    const slots = slotsForDate('2026-01-13', WINTER_NOW);
    expect(slots).toHaveLength(12);
    expect(slots[0].startsAt.toISOString()).toBe('2026-01-13T09:00:00.000Z');
    expect(slots[11].startsAt.toISOString()).toBe('2026-01-13T14:30:00.000Z');
    expect(slots.every((s) => s.bookable)).toBe(true);
  });

  test('offer 10:00 and 15:30 but not 09:30, 16:00 or 10:15', () => {
    expect(isOfferedSlot(new Date('2026-01-13T09:00:00Z'), WINTER_NOW)).toBe(true);
    expect(isOfferedSlot(new Date('2026-01-13T14:30:00Z'), WINTER_NOW)).toBe(true);
    expect(isOfferedSlot(new Date('2026-01-13T08:30:00Z'), WINTER_NOW)).toBe(false);
    expect(isOfferedSlot(new Date('2026-01-13T15:00:00Z'), WINTER_NOW)).toBe(false);
    expect(isOfferedSlot(new Date('2026-01-13T09:15:00Z'), WINTER_NOW)).toBe(false);
  });

  test('stay closed on Sunday', () => {
    expect(slotsForDate('2026-01-11', WINTER_NOW)).toEqual([]);
  });
});

describe('slots in summer (CEST, UTC+2)', () => {
  test('still run 10:00 to 15:30 on the wall clock, now 08:00Z to 13:30Z', () => {
    const slots = slotsForDate('2026-06-09', SUMMER_NOW);
    expect(slots).toHaveLength(12);
    expect(slots[0].startsAt.toISOString()).toBe('2026-06-09T08:00:00.000Z');
    expect(slots[11].startsAt.toISOString()).toBe('2026-06-09T13:30:00.000Z');
  });

  test('09:00Z is 11:00 in summer, a slot; 08:00Z is the first one', () => {
    expect(isOfferedSlot(new Date('2026-06-09T09:00:00Z'), SUMMER_NOW)).toBe(true);
    expect(isOfferedSlot(new Date('2026-06-09T07:30:00Z'), SUMMER_NOW)).toBe(false);
  });
});

describe('the days the clocks change', () => {
  test('spring forward, Sunday 29 March 2026: the day is 23 hours', () => {
    const { start, end } = clinicDayBounds(new Date('2026-03-29T12:00:00Z'));
    expect(start.toISOString()).toBe('2026-03-28T23:00:00.000Z');
    expect(end.toISOString()).toBe('2026-03-29T22:00:00.000Z');
    expect((end - start) / 3600000).toBe(23);
  });

  test('fall back, Sunday 25 October 2026: the day is 25 hours', () => {
    const { start, end } = clinicDayBounds(new Date('2026-10-25T12:00:00Z'));
    expect(start.toISOString()).toBe('2026-10-24T22:00:00.000Z');
    expect(end.toISOString()).toBe('2026-10-25T23:00:00.000Z');
    expect((end - start) / 3600000).toBe(25);
  });

  test('Monday after the spring change opens at 10:00 summer time', () => {
    const slots = slotsForDate('2026-03-30', new Date('2026-03-20T06:00:00Z'));
    expect(slots[0].startsAt.toISOString()).toBe('2026-03-30T08:00:00.000Z');
  });

  test('Monday after the fall change opens at 10:00 winter time', () => {
    const slots = slotsForDate('2026-10-26', new Date('2026-10-20T06:00:00Z'));
    expect(slots[0].startsAt.toISOString()).toBe('2026-10-26T09:00:00.000Z');
  });
});

describe('the clinic day', () => {
  test('rolls over at local midnight, winter', () => {
    expect(clinicDayKey(new Date('2026-01-13T22:59:59Z'))).toBe('2026-01-13');
    expect(clinicDayKey(new Date('2026-01-13T23:00:00Z'))).toBe('2026-01-14');
  });

  test('rolls over at local midnight, summer', () => {
    expect(clinicDayKey(new Date('2026-06-09T21:59:59Z'))).toBe('2026-06-09');
    expect(clinicDayKey(new Date('2026-06-09T22:00:00Z'))).toBe('2026-06-10');
  });

  test('midnight of a day, and null for a date that does not exist', () => {
    expect(clinicMidnight('2026-01-13').toISOString()).toBe('2026-01-12T23:00:00.000Z');
    expect(clinicMidnight('2026-06-09').toISOString()).toBe('2026-06-08T22:00:00.000Z');
    expect(clinicMidnight('2026-02-30')).toBeNull();
    expect(clinicMidnight('nope')).toBeNull();
  });
});

describe('labels', () => {
  test('the time label is the wall clock in the clinic zone', () => {
    expect(clinicTimeLabel(new Date('2026-01-13T09:00:00Z'))).toBe('10:00 AM');
    expect(clinicTimeLabel(new Date('2026-06-09T13:30:00Z'))).toBe('3:30 PM');
  });

  test('the zone label is CET in winter and CEST in summer', () => {
    expect(clinicZoneLabel(new Date('2026-01-13T09:00:00Z'))).toBe('CET');
    expect(clinicZoneLabel(new Date('2026-06-09T08:00:00Z'))).toBe('CEST');
  });
});
