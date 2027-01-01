// These tests use the original clinic: India time, open 10:00-18:00.
process.env.APPOINTMENT_TIMEZONE = 'Asia/Kolkata';
process.env.APPOINTMENT_CLOSE_MIN = '1080';

const {
  isOfferedSlot,
  slotsForDate,
  clinicDayKey,
  effectiveStatus,
  normalizeWhatsappNumber,
  buildWhatsappUrl,
  resolveWhatsappNumber,
  clinicTimeLabel,
} = require('../utils/appointmentRules');
const config = require('../config/environment');

// Monday 2026-06-01 05:30 IST.
const NOW = new Date('2026-06-01T00:00:00Z');

describe('isOfferedSlot', () => {
  test.each([
    ['a clinic day inside hours on the grid', '2026-06-02T04:30:00Z'],
    ['the first slot of a Saturday', '2026-06-06T04:30:00Z'],
    ['the last slot of the day (17:30 IST)', '2026-06-02T12:00:00Z'],
  ])('offers %s', (_label, iso) => {
    expect(isOfferedSlot(new Date(iso), NOW)).toBe(true);
  });

  test.each([
    ['a Sunday', '2026-06-07T04:30:00Z'],
    ['18:00 IST (closing time)', '2026-06-02T12:30:00Z'],
    ['09:30 IST (before opening)', '2026-06-02T04:00:00Z'],
    ['10:15 IST (off the grid)', '2026-06-02T04:45:00Z'],
    ['10:00:30 IST (not on a whole minute)', '2026-06-02T04:30:30Z'],
    ['more than 14 days ahead', '2026-06-16T04:30:00Z'],
  ])('refuses %s', (_label, iso) => {
    expect(isOfferedSlot(new Date(iso), NOW)).toBe(false);
  });

  test('refuses a slot less than 2 hours away and offers one exactly 2 hours away', () => {
    const at0830Ist = new Date('2026-06-02T03:00:00Z');
    expect(isOfferedSlot(new Date('2026-06-02T04:30:00Z'), at0830Ist)).toBe(false);
    expect(isOfferedSlot(new Date('2026-06-02T05:00:00Z'), at0830Ist)).toBe(true);
  });

  test('refuses an invalid date', () => {
    expect(isOfferedSlot(new Date('nope'), NOW)).toBe(false);
    expect(isOfferedSlot('2026-06-02T04:30:00Z', NOW)).toBe(false);
  });
});

describe('slotsForDate', () => {
  test('lists the 16 half-hour slots of a clinic day, 10:00 to 17:30 IST', () => {
    const slots = slotsForDate('2026-06-02', NOW);
    expect(slots).toHaveLength(16);
    expect(slots[0].startsAt.toISOString()).toBe('2026-06-02T04:30:00.000Z');
    expect(slots[15].startsAt.toISOString()).toBe('2026-06-02T12:00:00.000Z');
    expect(slots.every((s) => s.bookable)).toBe(true);
  });

  test('marks slots inside the lead time as not bookable', () => {
    const slots = slotsForDate('2026-06-01', NOW);
    // Now is 05:30 IST, so 10:00 IST and later are all at least 2 h away.
    expect(slots.every((s) => s.bookable)).toBe(true);
    const lateNow = new Date('2026-06-01T05:00:00Z'); // 10:30 IST
    const late = slotsForDate('2026-06-01', lateNow);
    expect(late.filter((s) => !s.bookable)).toHaveLength(5); // 10:00 .. 12:00 IST
    expect(late[5].bookable).toBe(true); // 12:30 IST is exactly 2 h away
  });

  test('is empty for a Sunday and for a malformed or impossible date', () => {
    expect(slotsForDate('2026-06-07', NOW)).toEqual([]);
    expect(slotsForDate('07-06-2026', NOW)).toEqual([]);
    expect(slotsForDate('2026-02-30', NOW)).toEqual([]);
    expect(slotsForDate(undefined, NOW)).toEqual([]);
  });
});

describe('clinicDayKey', () => {
  test('23:59:59 IST is still the same Kolkata day and 00:00 IST is the next', () => {
    expect(clinicDayKey(new Date('2026-06-01T18:29:59Z'))).toBe('2026-06-01');
    expect(clinicDayKey(new Date('2026-06-01T18:30:00Z'))).toBe('2026-06-02');
    expect(clinicDayKey(new Date('2026-05-31T18:30:00Z'))).toBe('2026-06-01');
  });
});

describe('effectiveStatus', () => {
  const startsAt = new Date('2026-06-02T04:30:00Z');

  test('a requested appointment past its start reads expired', () => {
    expect(effectiveStatus({ status: 'requested', startsAt }, new Date('2026-06-02T04:30:00Z'))).toBe('expired');
    expect(effectiveStatus({ status: 'requested', startsAt }, new Date('2026-06-02T04:29:59Z'))).toBe('requested');
  });

  test('confirmed and cancelled keep their stored status', () => {
    const later = new Date('2026-06-03T00:00:00Z');
    expect(effectiveStatus({ status: 'confirmed', startsAt }, later)).toBe('confirmed');
    expect(effectiveStatus({ status: 'cancelled', startsAt }, later)).toBe('cancelled');
  });
});

describe('normalizeWhatsappNumber', () => {
  test.each([
    ['a number with a country code', '919876543210', '919876543210'],
    ['plus signs, spaces and dashes', '+91 98765-43210', '919876543210'],
    ['ten digits (Indian)', '9876543210', '919876543210'],
    ['a 00 prefix', '00491573722628', '491573722628'],
    ['a numeric value', 9876543210, '919876543210'],
  ])('accepts %s', (_label, raw, expected) => {
    expect(normalizeWhatsappNumber(raw)).toBe(expected);
  });

  test.each([
    ['too short', '12345'],
    ['too long', '1234567890123456'],
    ['empty', ''],
    ['null', null],
    ['undefined', undefined],
    ['letters only', 'abc'],
  ])('rejects %s', (_label, raw) => {
    expect(normalizeWhatsappNumber(raw)).toBeNull();
  });
});

describe('buildWhatsappUrl and resolveWhatsappNumber', () => {
  test('builds a click-to-chat link with an encoded greeting', () => {
    expect(buildWhatsappUrl('9876543210', 'Hello there')).toBe('https://wa.me/919876543210?text=Hello%20there');
    expect(buildWhatsappUrl('9876543210')).toBe('https://wa.me/919876543210');
  });

  test('returns null for an unusable number', () => {
    expect(buildWhatsappUrl('12')).toBeNull();
  });

  test('uses the dietician number, else the clinic number, else nothing', () => {
    expect(resolveWhatsappNumber('9876543210')).toBe('919876543210');
    expect(resolveWhatsappNumber(null)).toBe('4915737226286');
    expect(resolveWhatsappNumber('12')).toBe('4915737226286');

    const original = config.appointments;
    config.appointments = { clinicWhatsappNumber: 'bad' };
    try {
      expect(resolveWhatsappNumber(null)).toBeNull();
    } finally {
      config.appointments = original;
    }
  });
});

describe('clinicTimeLabel', () => {
  test('formats the Kolkata clock time', () => {
    expect(clinicTimeLabel(new Date('2026-06-02T04:30:00Z'))).toBe('10:00 AM');
    expect(clinicTimeLabel(new Date('2026-06-02T12:00:00Z'))).toBe('5:30 PM');
    expect(clinicTimeLabel(new Date('2026-06-01T18:30:00Z'))).toBe('12:00 AM');
  });
});
