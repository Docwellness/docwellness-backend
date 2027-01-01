/**
 * Pure rules for patient appointments: the clinic's hours and slot grid, what
 * counts as a bookable slot, the effective status of an appointment and the
 * WhatsApp click-to-chat link. Everything is computed in the clinic's time
 * zone, an IANA zone name (default Europe/Berlin, so CET in winter and CEST in
 * summer: 10:00 stays 10:00 on the wall clock across the change). Conversions
 * use Intl, which knows daylight saving, so no offset is hard-coded. `now` is
 * always a parameter so tests can fix the clock.
 *
 * Zone, hours, slot length, lead time and horizon default to the values below
 * and can be overridden by env vars (read on each call, so a test or a restart
 * picks them up): APPOINTMENT_TIMEZONE (IANA name), APPOINTMENT_DAYS (comma list
 * of weekdays, 0 = Sunday), APPOINTMENT_OPEN_MIN and APPOINTMENT_CLOSE_MIN
 * (minutes after midnight in that zone), APPOINTMENT_SLOT_MIN,
 * APPOINTMENT_LEAD_MIN, APPOINTMENT_HORIZON_DAYS.
 */

const config = require('../config/environment');

const MINUTE_MS = 60 * 1000;
const DAY_MS = 24 * 60 * MINUTE_MS;

const DEFAULTS = {
  timezone: 'Europe/Berlin',
  days: [1, 2, 3, 4, 5, 6],
  openMin: 10 * 60,
  closeMin: 16 * 60,
  slotMin: 30,
  leadMin: 120,
  horizonDays: 14,
};

const intFromEnv = (name, fallback) => {
  const n = Number.parseInt(process.env[name], 10);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
};

const isValidZone = (zone) => {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: zone });
    return true;
  } catch {
    return false;
  }
};

function getRules() {
  const days = process.env.APPOINTMENT_DAYS
    ? process.env.APPOINTMENT_DAYS.split(',')
        .map((d) => Number.parseInt(d, 10))
        .filter((d) => d >= 0 && d <= 6)
    : DEFAULTS.days;
  const zone = process.env.APPOINTMENT_TIMEZONE;
  return {
    timezone: zone && isValidZone(zone) ? zone : DEFAULTS.timezone,
    days,
    openMin: intFromEnv('APPOINTMENT_OPEN_MIN', DEFAULTS.openMin),
    closeMin: intFromEnv('APPOINTMENT_CLOSE_MIN', DEFAULTS.closeMin),
    slotMin: intFromEnv('APPOINTMENT_SLOT_MIN', DEFAULTS.slotMin) || DEFAULTS.slotMin,
    leadMin: intFromEnv('APPOINTMENT_LEAD_MIN', DEFAULTS.leadMin),
    horizonDays: intFromEnv('APPOINTMENT_HORIZON_DAYS', DEFAULTS.horizonDays),
  };
}

/** The clock the appointment controllers read, so tests can fix it with jest.spyOn. */
const now = () => new Date();

const YMD = /^(\d{4})-(\d{2})-(\d{2})$/;
const WEEKDAYS = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };

const formatterCache = new Map();
function formatter(zone) {
  let f = formatterCache.get(zone);
  if (!f) {
    f = new Intl.DateTimeFormat('en-US', {
      timeZone: zone,
      hourCycle: 'h23',
      weekday: 'short',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    });
    formatterCache.set(zone, f);
  }
  return f;
}

/** The wall-clock fields of `date` in `zone` (default: the clinic zone). */
function zonedParts(date, zone = getRules().timezone) {
  const out = {};
  for (const { type, value } of formatter(zone).formatToParts(date)) {
    if (type !== 'literal') out[type] = value;
  }
  return {
    year: Number(out.year),
    month: Number(out.month),
    day: Number(out.day),
    hour: Number(out.hour) % 24,
    minute: Number(out.minute),
    second: Number(out.second),
    weekday: WEEKDAYS[out.weekday],
  };
}

/** How far `zone` is ahead of UTC at `date`, in ms (daylight saving included). */
function zoneOffsetMs(date, zone) {
  const p = zonedParts(date, zone);
  const asUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
  return asUtc - (date.getTime() - date.getUTCMilliseconds());
}

/** The UTC instant at which the wall clock of `zone` reads the given date and time. */
function zonedWallToUtc(year, month, day, hour, minute, zone = getRules().timezone) {
  const guess = Date.UTC(year, month - 1, day, hour, minute);
  let instant = guess - zoneOffsetMs(new Date(guess), zone);
  // The offset at the guess can differ from the offset at the answer around a
  // clock change; one more pass settles it.
  const corrected = guess - zoneOffsetMs(new Date(instant), zone);
  if (corrected !== instant) instant = corrected;
  return new Date(instant);
}

/** 'YYYY-MM-DD' of `date` on the clinic's calendar. */
function clinicDayKey(date) {
  const p = zonedParts(date);
  return `${String(p.year).padStart(4, '0')}-${String(p.month).padStart(2, '0')}-${String(p.day).padStart(2, '0')}`;
}

/** The UTC instant of 00:00 in the clinic zone on a 'YYYY-MM-DD' day, or null when it is not a real date. */
function clinicMidnight(dateYmd) {
  const match = YMD.exec(String(dateYmd));
  if (!match) return null;
  const [, y, m, d] = match.map(Number);
  const utc = new Date(Date.UTC(y, m - 1, d));
  if (utc.getUTCFullYear() !== y || utc.getUTCMonth() !== m - 1 || utc.getUTCDate() !== d) return null;
  return zonedWallToUtc(y, m, d, 0, 0);
}

/**
 * The start (inclusive) and end (exclusive) of the clinic day that `date` is
 * on. A day is 23 or 25 hours long on the days the clocks change.
 */
function clinicDayBounds(date) {
  const key = clinicDayKey(date);
  const [y, m, d] = key.split('-').map(Number);
  const next = new Date(Date.UTC(y, m - 1, d + 1));
  return {
    start: clinicMidnight(key),
    end: zonedWallToUtc(next.getUTCFullYear(), next.getUTCMonth() + 1, next.getUTCDate(), 0, 0),
  };
}

/** Weekday (0 = Sunday) and minutes after midnight of `date` in the clinic zone. */
function clinicParts(date) {
  const p = zonedParts(date);
  return {
    weekday: p.weekday,
    minuteOfDay: p.hour * 60 + p.minute,
    onWholeMinute: p.second === 0 && date.getUTCMilliseconds() === 0,
  };
}

/** Whether `startsAt` is a slot the clinic offers and a patient may book at `now`. */
function isOfferedSlot(startsAt, now = new Date()) {
  if (!(startsAt instanceof Date) || Number.isNaN(startsAt.getTime())) return false;
  const rules = getRules();
  const t = startsAt.getTime();
  if (t < now.getTime() + rules.leadMin * MINUTE_MS) return false;
  if (t > now.getTime() + rules.horizonDays * DAY_MS) return false;

  const { weekday, minuteOfDay, onWholeMinute } = clinicParts(startsAt);
  if (!onWholeMinute || !rules.days.includes(weekday)) return false;
  if (minuteOfDay < rules.openMin || minuteOfDay + rules.slotMin > rules.closeMin) return false;
  return (minuteOfDay - rules.openMin) % rules.slotMin === 0;
}

/**
 * Every slot of a clinic day as `{ startsAt, bookable }`, in time order.
 * `bookable` is false for slots inside the lead time or past the horizon.
 * Empty for a malformed date or a day the clinic is closed. Each slot is built
 * from the wall clock, so 10:00 is 10:00 on a daylight-saving day too.
 */
function slotsForDate(dateYmd, now = new Date()) {
  const midnight = clinicMidnight(dateYmd);
  if (!midnight) return [];
  const rules = getRules();
  if (!rules.days.includes(clinicParts(midnight).weekday)) return [];

  const [y, mo, d] = dateYmd.split('-').map(Number);
  const slots = [];
  for (let m = rules.openMin; m + rules.slotMin <= rules.closeMin; m += rules.slotMin) {
    const startsAt = zonedWallToUtc(y, mo, d, Math.floor(m / 60), m % 60);
    slots.push({ startsAt, bookable: isOfferedSlot(startsAt, now) });
  }
  return slots;
}

/**
 * Whether a slot starting at `startsAt` overlaps any of the dietician's
 * unavailability `blocks` (`{ startsAt, endsAt }`). The slot runs for the
 * clinic slot length, and only a real overlap counts: a block that ends exactly
 * when the slot starts, or starts exactly when it ends, leaves it free.
 */
function overlapsBlock(startsAt, blocks, slotMin = getRules().slotMin) {
  const start = new Date(startsAt).getTime();
  const end = start + slotMin * MINUTE_MS;
  return blocks.some((b) => new Date(b.startsAt).getTime() < end && new Date(b.endsAt).getTime() > start);
}

/** The stored status, except a requested appointment that has started reads as expired. */
function effectiveStatus(appointment, now = new Date()) {
  if (appointment.status === 'requested' && now.getTime() >= new Date(appointment.startsAt).getTime()) {
    return 'expired';
  }
  return appointment.status;
}

/**
 * Digits with a country code, or null when `raw` cannot be a phone number:
 * non-digits and a leading 00 are stripped, a 10-digit number is taken as
 * Indian (91 added), and the result must be 10 to 15 digits.
 */
function normalizeWhatsappNumber(raw) {
  if (raw === null || raw === undefined) return null;
  let digits = String(raw).replace(/\D/g, '').replace(/^00/, '');
  if (digits.length === 10) digits = `91${digits}`;
  return digits.length >= 10 && digits.length <= 15 ? digits : null;
}

/** 'h:mm AM/PM' of `date` in the clinic zone. */
function clinicTimeLabel(date) {
  const { minuteOfDay } = clinicParts(date);
  const h24 = Math.floor(minuteOfDay / 60);
  const mm = String(minuteOfDay % 60).padStart(2, '0');
  return `${h24 % 12 || 12}:${mm} ${h24 < 12 ? 'AM' : 'PM'}`;
}

/** The clinic zone's short name at `date`: 'CET' or 'CEST' for Berlin, 'IST' for Kolkata. */
function clinicZoneLabel(date) {
  if (['Asia/Kolkata', 'Asia/Calcutta'].includes(getRules().timezone)) return 'IST';
  const part = new Intl.DateTimeFormat('en-GB', { timeZone: getRules().timezone, timeZoneName: 'short' })
    .formatToParts(date)
    .find((p) => p.type === 'timeZoneName');
  return part ? part.value : '';
}

/** `https://wa.me/<digits>` with an optional pre-filled text, or null for an unusable number. */
function buildWhatsappUrl(number, text) {
  const digits = normalizeWhatsappNumber(number);
  if (!digits) return null;
  return text ? `https://wa.me/${digits}?text=${encodeURIComponent(text)}` : `https://wa.me/${digits}`;
}

/** The number a chat should open: the dietician's, else the clinic's, else null. */
function resolveWhatsappNumber(dieticianNumber) {
  return normalizeWhatsappNumber(dieticianNumber) || normalizeWhatsappNumber(config.appointments.clinicWhatsappNumber);
}

module.exports = {
  now,
  getRules,
  zonedParts,
  zonedWallToUtc,
  clinicMidnight,
  clinicDayKey,
  clinicDayBounds,
  isOfferedSlot,
  slotsForDate,
  overlapsBlock,
  effectiveStatus,
  normalizeWhatsappNumber,
  clinicTimeLabel,
  clinicZoneLabel,
  buildWhatsappUrl,
  resolveWhatsappNumber,
};
