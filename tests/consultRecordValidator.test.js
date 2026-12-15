const {
  validateConsultRecord,
  MAX_STRING_LENGTH,
  MAX_LIST_ITEMS,
  MAX_FIELDS,
} = require('../utils/consultRecordValidator');
const { contractExample } = require('./helpers/consultRecordContract');

const field = (overrides) => ({ label: 'Age', value: 1, unit: null, status: 'confirmed', ...overrides });

const payload = (overrides = {}) => ({
  event: 'consultation.record',
  session_id: 'consult-session-1',
  consultation_id: '65a1b2c3d4e5f60718293a4b',
  client: { identity: 'user-1', name: 'Anna' },
  dietician: { identity: 'dietician-1', name: 'Dr. Rao' },
  ai_consent: true,
  final: true,
  form_version: 'v1',
  started_at: '2026-01-01T10:00:00Z',
  saved_at: '2026-01-01T10:30:00Z',
  unconfirmed_fields: ['age'],
  fields: {
    age: field({ status: 'suggested', value: 34, unit: 'years', source: 'asked', confidence: 'medium' }),
    notes: field({ label: 'Notes', value: 'text', source: 'host' }),
  },
  ...overrides,
});

const withField = (overrides, key = 'age') => payload({ fields: { [key]: field(overrides) } });
const invalid = (p) => {
  const result = validateConsultRecord(p);
  expect(result.ok).toBe(false);
  return result.error;
};

describe('validateConsultRecord', () => {
  test('accepts the contract example exactly and normalises it', () => {
    const result = validateConsultRecord(contractExample());

    expect(result.ok).toBe(true);
    expect(result.record).toMatchObject({
      sessionId: '20261020-221500-a1b2c3',
      consultationId: 'c-8812',
      clientIdentity: 'user-123',
      dieticianIdentity: 'dietician-7',
      aiConsent: true,
      final: true,
      formVersion: '3f9a1c02de',
      unconfirmedFields: [],
    });
    expect(result.record.startedAt).toEqual(new Date('2026-10-20T22:15:00+02:00'));
    expect(result.record.fields).toEqual([
      {
        key: 'current_weight_kg',
        label: 'Current weight',
        value: 72.5,
        unit: 'kg',
        status: 'confirmed',
        source: 'asked',
        confidence: 'high',
      },
      {
        key: 'conditions',
        label: 'Medical conditions',
        value: ['Thyroid'],
        unit: null,
        status: 'confirmed',
        source: 'volunteered',
        confidence: 'high',
      },
      {
        key: 'sleep_hours',
        label: 'Sleep per night',
        value: null,
        unit: 'hours',
        status: 'empty',
        source: null,
        confidence: null,
      },
    ]);
  });

  test('drops evidence from every field', () => {
    const result = validateConsultRecord(
      withField({ evidence: 'I weigh 80 kilos, said the patient' })
    );

    expect(result.ok).toBe(true);
    expect(result.record.fields[0]).not.toHaveProperty('evidence');
    expect(JSON.stringify(result.record)).not.toContain('kilos');
  });

  test('defaults an omitted label, unit, source and confidence to null', () => {
    const result = validateConsultRecord(payload({ fields: { age: { status: 'empty' } } }));

    expect(result.record.fields).toEqual([
      { key: 'age', label: null, value: null, unit: null, status: 'empty', source: null, confidence: null },
    ]);
  });

  test('accepts every status', () => {
    const statuses = ['confirmed', 'suggested', 'needs_review', 'conflict', 'empty'];
    const fields = Object.fromEntries(statuses.map((status, i) => [`f${i}`, field({ status })]));
    expect(validateConsultRecord(payload({ fields })).ok).toBe(true);
  });

  test('rejects an unknown status', () => {
    expect(invalid(withField({ status: 'approved' }))).toBe('fields.age.status is invalid');
  });

  test.each([
    ['number', 12.5],
    ['string', 'x'.repeat(MAX_STRING_LENGTH)],
    ['yes', 'yes'],
    ['date', '2026-01-01'],
    ['string list', ['a', 'b']],
    ['null', null],
  ])('accepts a %s value', (name, value) => {
    expect(validateConsultRecord(withField({ value })).ok).toBe(true);
  });

  test.each([
    ['object', { a: 1 }],
    ['boolean', true],
    ['NaN', NaN],
    ['string over the limit', 'x'.repeat(MAX_STRING_LENGTH + 1)],
    ['list over the limit', Array(MAX_LIST_ITEMS + 1).fill('a')],
    ['list of non-strings', [1, 2]],
    ['list item over the limit', ['x'.repeat(MAX_STRING_LENGTH + 1)]],
  ])('rejects a %s value', (name, value) => {
    expect(invalid(withField({ value }))).toBe('fields.age.value is invalid');
  });

  test('error text never contains the offending value', () => {
    const error = invalid(withField({ value: { secret: 'patient-said-this' } }));
    expect(error).not.toContain('patient-said-this');
  });

  test('rejects more than the maximum number of fields', () => {
    const fields = Object.fromEntries(Array.from({ length: MAX_FIELDS + 1 }, (_, i) => [`f${i}`, field()]));
    expect(invalid(payload({ fields }))).toBe('fields is invalid');
  });

  test('accepts exactly the maximum number of fields', () => {
    const fields = Object.fromEntries(Array.from({ length: MAX_FIELDS }, (_, i) => [`f${i}`, field()]));
    expect(validateConsultRecord(payload({ fields })).ok).toBe(true);
  });

  test.each(['', 'has space', '$set', 'a'.repeat(65), '.leading-dot'])('rejects key %p', (key) => {
    expect(invalid(withField({}, key))).toBe('fields has an invalid key');
  });

  test.each([
    ['an array', [field()]],
    ['null', null],
  ])('rejects fields that are %s', (name, fields) => {
    expect(invalid(payload({ fields }))).toBe('fields is invalid');
  });

  test('rejects a field that is not an object', () => {
    expect(invalid(payload({ fields: { age: 5 } }))).toBe('fields.age is not an object');
  });

  test.each([
    ['event', 'something.else'],
    ['session_id', undefined],
    ['consultation_id', 'has spaces'],
    ['consultation_id', 'x'.repeat(65)],
    ['client', 'user-1'],
    ['client', { identity: '' }],
    ['dietician', { name: 'no identity' }],
    ['dietician', 7],
    ['ai_consent', 'true'],
    ['final', 1],
    ['saved_at', 'not a date'],
  ])('rejects an invalid %s', (name, value) => {
    expect(invalid(payload({ [name]: value }))).toBe(`${name} is invalid`);
  });

  describe.each(['saved_at', 'started_at'])('%s as an ISO date-time with a timezone', (name) => {
    test.each([
      '2026-01-01T10:30:00Z',
      '2026-01-01T10:30:00.123Z',
      '2026-10-20T23:08:41+02:00',
      '2026-10-20T23:08:41+0200',
      '2026-10-20T23:08:41.5+02:00',
    ])('accepts %s', (value) => {
      expect(validateConsultRecord(payload({ [name]: value })).ok).toBe(true);
    });

    test.each([
      '2026-01-01T10:30:00',
      '2026-01-01T10:30:00.123',
      '01-01-2026',
      '2026-01-01',
    ])('rejects %s', (value) => {
      expect(invalid(payload({ [name]: value }))).toBe(`${name} is invalid`);
    });
  });

  test('rejects the old assumed shape: flat ids and a field array', () => {
    const old = payload({
      client: undefined,
      dietician: undefined,
      client_id: 'user-1',
      dietician_id: 'dietician-1',
      fields: [{ key: 'age', status: 'confirmed', value: 1 }],
    });
    expect(invalid(old)).toBe('client is invalid');
  });

  test('rejects a non-object payload', () => {
    expect(invalid(null)).toBe('payload is not an object');
    expect(invalid([])).toBe('payload is not an object');
  });

  test('accepts an unknown but sane confidence or source word and rejects a malformed one', () => {
    expect(validateConsultRecord(withField({ confidence: 'very_high', source: 'inferred' })).ok).toBe(true);
    expect(invalid(withField({ confidence: 0.8 }))).toBe('fields.age.confidence is invalid');
    expect(invalid(withField({ confidence: 'x'.repeat(33) }))).toBe('fields.age.confidence is invalid');
    expect(invalid(withField({ source: 'Not Valid!' }))).toBe('fields.age.source is invalid');
  });

  test('rejects a malformed label or unit', () => {
    expect(invalid(withField({ label: '' }))).toBe('fields.age.label is invalid');
    expect(invalid(withField({ label: 'x'.repeat(201) }))).toBe('fields.age.label is invalid');
    expect(invalid(withField({ unit: 5 }))).toBe('fields.age.unit is invalid');
  });

  test('rejects unconfirmed_fields that are not valid keys', () => {
    expect(invalid(payload({ unconfirmed_fields: ['$bad'] }))).toBe('unconfirmed_fields is invalid');
  });
});
