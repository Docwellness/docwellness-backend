/**
 * Pure rules for patient appointments: the clinic's fixed hours and slot grid,
 * what counts as a bookable slot, the effective status of an appointment and
 * the WhatsApp click-to-chat link. Everything is computed in the clinic zone
 * Asia/Kolkata, which has no DST, so a fixed +05:30 offset is exact (same
 * approach as utils/planEnd.js). `now` is always a parameter so tests can fix
 * the clock.
 *
 * Hours, slot length, lead time and horizon default to the values below and
 * can be overridden by env vars (read on each call, so a test or a restart
 * picks them up): APPOINTMENT_DAYS (comma list of weekdays, 0 = Sunday),
 * APPOINTMENT_OPEN_MIN and APPOINTMENT_CLOSE_MIN (minutes after IST midnight),
 * APPOINTMENT_SLOT_MIN, APPOINTMENT_LEAD_MIN, APPOINTMENT_HORIZON_DAYS.
 */

const config = require('../config/environment');
const { istDayKey } = require('./planEnd');

const IST_OFFSET_MS = 5.5 * 60 * 60 * 1000;
const MINUTE_MS = 60 * 1000;
const DAY_MS = 24 * 60 * MINUTE_MS;

const DEFAULTS = {
  days: [1, 2, 3, 4, 5, 6],
  openMin: 10 * 60,
  closeMin: 18 * 60,
  slotMin: 30,
  leadMin: 120,
  horizonDays: 14,
};

const intFromEnv = (name, fallback) => {
  const n = Number.parseInt(process.env[name], 10);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
};

function getRules() {
  const days = process.env.APPOINTMENT_DAYS
    ? process.env.APPOINTMENT_DAYS.split(',')
        .map((d) => Number.parseInt(d, 10))
        .filter((d) => d >= 0 && d <= 6)
    : DEFAULTS.days;
  return {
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

const YMD =/^(\d{4})-(\d{2})-(\d{2})$/;

/** The UTC instant of 00:00 Asia/Kolkata on a 'YYYY-MM-DD' day, or null when it is not a real date. */
function istMidnight(dateYmd) {
  const match = YMD.exec(String(dateYmd));
  if (!match) return null;
  const [, y, m, d] = match.map(Number);
  const utc = new Date(Date.UTC(y, m - 1, d));
  if (utc.getUTCFullYear() !== y || utc.getUTCMonth() !== m - 1 || utc.getUTCDate() !== d) return null;
  return new Date(utc.getTime() - IST_OFFSET_MS);
}

/** Weekday (0 = Sunday) and minutes after midnight of `date` in Asia/Kolkata. */
function istParts(date) {
  const shifted = new Date(date.getTime() + IST_OFFSET_MS);
  return {
    weekday: shifted.getUTCDay(),
    minuteOfDay: shifted.getUTCHours() * 60 + shifted.getUTCMinutes(),
    onWholeMinute: shifted.getUTCSeconds() === 0 && shifted.getUTCMilliseconds() === 0,
  };
}

/** Whether `startsAt` is a slot the clinic offers and a patient may book at `now`. */
function isOfferedSlot(startsAt, now = new Date()) {
  if (!(startsAt instanceof Date) || Number.isNaN(startsAt.getTime())) return false;
  const rules = getRules();
  const t = startsAt.getTime();
  if (t < now.getTime() + rules.leadMin * MINUTE_MS) return false;
  if (t > now.getTime() + rules.horizonDays * DAY_MS) return false;

  const { weekday, minuteOfDay, onWholeMinute } = istParts(startsAt);
  if (!onWholeMinute || !rules.days.includes(weekday)) return false;
  if (minuteOfDay < rules.openMin || minuteOfDay + rules.slotMin > rules.closeMin) return false;
  return (minuteOfDay - rules.openMin) % rules.slotMin === 0;
}

/**
 * Every slot of an Asia/Kolkata day as `{ startsAt, bookable }`, in time
 * order. `bookable` is false for slots inside the lead time or past the
 * horizon. Empty for a malformed date or a day the clinic is closed.
 */
function slotsForDate(dateYmd, now = new Date()) {
  const midnight = istMidnight(dateYmd);
  if (!midnight) return [];
  const rules = getRules();
  if (!rules.days.includes(istParts(midnight).weekday)) return [];

  const slots = [];
  for (let m = rules.openMin; m + rules.slotMin <= rules.closeMin; m += rules.slotMin) {
    const startsAt = new Date(midnight.getTime() + m * MINUTE_MS);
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

/** 'h:mm AM/PM' of `date` in Asia/Kolkata. */
function istTimeLabel(date) {
  const { minuteOfDay } = istParts(date);
  const h24 = Math.floor(minuteOfDay / 60);
  const mm = String(minuteOfDay % 60).padStart(2, '0');
  return `${h24 % 12 || 12}:${mm} ${h24 < 12 ? 'AM' : 'PM'}`;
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
  istMidnight,
  istDayKey,
  isOfferedSlot,
  slotsForDate,
  overlapsBlock,
  effectiveStatus,
  normalizeWhatsappNumber,
  istTimeLabel,
  buildWhatsappUrl,
  resolveWhatsappNumber,
};
