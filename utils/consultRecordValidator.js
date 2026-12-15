/**
 * Structural validation and normalisation of a consultation record delivered
 * by the consult service (contract: consult-stack docs/BACKEND_INTEGRATION.md).
 * Pure: no I/O. Errors name the path that failed, never the value, so a refusal
 * can be logged or returned without leaking content.
 *
 * Payload (all keys snake_case):
 *   event: 'consultation.record', final, session_id,
 *   consultation_id (the room id), form_version?, started_at?, saved_at?,
 *   dietician: { identity, name? }, client: { identity, name? }, ai_consent,
 *   fields: { <key>: { label?, value, unit?, status, source?, confidence?, evidence? } },
 *   unconfirmed_fields?
 *
 * Fields are normalised to an array of { key, label, value, unit, status,
 * source, confidence }. `evidence` (the patient's quoted words) is never kept.
 */

const FIELD_STATUSES = ['confirmed', 'suggested', 'needs_review', 'conflict', 'empty'];
const RECORD_EVENT = 'consultation.record';
const MAX_STRING_LENGTH = 2000;
const MAX_LIST_ITEMS = 50;
const MAX_FIELDS = 100;
const MAX_LABEL_LENGTH = 200;
const MAX_UNIT_LENGTH = 32;

const KEY_PATTERN = /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,63}$/;
const ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;
// `source` (asked, volunteered, pinned, host) and `confidence` (high, medium,
// low) are short lowercase words; unknown but sane values are kept.
const WORD_PATTERN = /^[a-z_]{1,32}$/;

const isPlainObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const isShortString = (v, max) => typeof v === 'string' && v.length > 0 && v.length <= max;
// An ISO date-time with an explicit timezone designator (Z or +hh:mm): a naive
// one would be read in the backend host's local time, and a looser shape lets
// a day-first date such as 01-01-2026 through.
const ISO_DATE_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})$/i;
const isDateTimeString = (v) =>
  typeof v === 'string' && v.length <= 64 && ISO_DATE_TIME.test(v) && !Number.isNaN(Date.parse(v));

function validValue(value) {
  if (value === null) return true;
  if (typeof value === 'number') return Number.isFinite(value);
  if (typeof value === 'string') return value.length <= MAX_STRING_LENGTH;
  if (Array.isArray(value)) {
    return (
      value.length <= MAX_LIST_ITEMS &&
      value.every((item) => typeof item === 'string' && item.length <= MAX_STRING_LENGTH)
    );
  }
  return false;
}

function normaliseField(key, field) {
  const path = `fields.${key}`;
  if (!KEY_PATTERN.test(key)) return { error: 'fields has an invalid key' };
  if (!isPlainObject(field)) return { error: `${path} is not an object` };
  if (!FIELD_STATUSES.includes(field.status)) return { error: `${path}.status is invalid` };
  if (field.value !== undefined && !validValue(field.value)) return { error: `${path}.value is invalid` };
  if (field.label != null && !isShortString(field.label, MAX_LABEL_LENGTH)) {
    return { error: `${path}.label is invalid` };
  }
  if (field.unit != null && !isShortString(field.unit, MAX_UNIT_LENGTH)) {
    return { error: `${path}.unit is invalid` };
  }
  for (const name of ['source', 'confidence']) {
    if (field[name] != null && !(typeof field[name] === 'string' && WORD_PATTERN.test(field[name]))) {
      return { error: `${path}.${name} is invalid` };
    }
  }
  return {
    field: {
      key,
      label: field.label ?? null,
      value: field.value === undefined ? null : field.value,
      unit: field.unit ?? null,
      status: field.status,
      source: field.source ?? null,
      confidence: field.confidence ?? null,
    },
  };
}

// `{ identity, name? }`; the identity is `user-<id>` / `dietician-<id>`.
const validParty = (party) => isPlainObject(party) && isShortString(party.identity, 128);

/**
 * @returns {{ ok: true, record: Object } | { ok: false, error: string }}
 */
function validateConsultRecord(payload) {
  const fail = (error) => ({ ok: false, error });
  if (!isPlainObject(payload)) return fail('payload is not an object');

  if (payload.event !== RECORD_EVENT) return fail('event is invalid');
  if (!isShortString(payload.session_id, 128)) return fail('session_id is invalid');
  if (typeof payload.consultation_id !== 'string' || !ID_PATTERN.test(payload.consultation_id)) {
    return fail('consultation_id is invalid');
  }
  if (!validParty(payload.client)) return fail('client is invalid');
  if (!validParty(payload.dietician)) return fail('dietician is invalid');
  if (typeof payload.ai_consent !== 'boolean') return fail('ai_consent is invalid');
  if (typeof payload.final !== 'boolean') return fail('final is invalid');
  if (payload.form_version != null && !isShortString(payload.form_version, 64)) {
    return fail('form_version is invalid');
  }
  for (const key of ['started_at', 'saved_at']) {
    if (payload[key] != null && !isDateTimeString(payload[key])) return fail(`${key} is invalid`);
  }

  if (!isPlainObject(payload.fields)) return fail('fields is invalid');
  const entries = Object.entries(payload.fields);
  if (entries.length > MAX_FIELDS) return fail('fields is invalid');
  const fields = [];
  for (const [key, value] of entries) {
    const { field, error } = normaliseField(key, value);
    if (error) return fail(error);
    fields.push(field);
  }

  const unconfirmed = payload.unconfirmed_fields ?? [];
  if (
    !Array.isArray(unconfirmed) ||
    unconfirmed.length > MAX_FIELDS ||
    !unconfirmed.every((k) => typeof k === 'string' && KEY_PATTERN.test(k))
  ) {
    return fail('unconfirmed_fields is invalid');
  }

  return {
    ok: true,
    record: {
      sessionId: payload.session_id,
      consultationId: payload.consultation_id,
      clientIdentity: payload.client.identity,
      dieticianIdentity: payload.dietician.identity,
      aiConsent: payload.ai_consent,
      final: payload.final,
      formVersion: payload.form_version ?? null,
      startedAt: payload.started_at ? new Date(payload.started_at) : null,
      savedAt: payload.saved_at ? new Date(payload.saved_at) : null,
      fields,
      unconfirmedFields: unconfirmed,
    },
  };
}

module.exports = {
  validateConsultRecord,
  FIELD_STATUSES,
  RECORD_EVENT,
  MAX_STRING_LENGTH,
  MAX_LIST_ITEMS,
  MAX_FIELDS,
};
