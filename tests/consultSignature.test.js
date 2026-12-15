const { verifyConsultSignature, signConsultBody } = require('../utils/consultSignature');

const SECRET = 'webhook-secret-for-tests';
const NOW = 1_800_000_000_000; // epoch ms
const TS = String(NOW / 1000);
const BODY = Buffer.from('{"session_id":"s1","fields":[]}');

const valid = () => ({
  secret: SECRET,
  timestamp: TS,
  signature: signConsultBody({ secret: SECRET, timestamp: TS, rawBody: BODY }),
  rawBody: BODY,
  now: NOW,
});

describe('verifyConsultSignature', () => {
  test('accepts a correct, fresh signature', () => {
    expect(verifyConsultSignature(valid())).toBe(true);
  });

  test('rejects a signature made with another secret', () => {
    const args = valid();
    args.signature = signConsultBody({ secret: 'other', timestamp: TS, rawBody: BODY });
    expect(verifyConsultSignature(args)).toBe(false);
  });

  test('rejects a stale timestamp', () => {
    const args = { ...valid(), now: NOW + 301 * 1000 };
    expect(verifyConsultSignature(args)).toBe(false);
  });

  test('rejects a timestamp in the future', () => {
    const args = { ...valid(), now: NOW - 301 * 1000 };
    expect(verifyConsultSignature(args)).toBe(false);
  });

  test('accepts timestamps right at the 300 second edge in both directions', () => {
    expect(verifyConsultSignature({ ...valid(), now: NOW + 300 * 1000 })).toBe(true);
    expect(verifyConsultSignature({ ...valid(), now: NOW - 300 * 1000 })).toBe(true);
  });

  test('rejects a signature of a different length without throwing', () => {
    expect(verifyConsultSignature({ ...valid(), signature: 'sha256=abcd' })).toBe(false);
    expect(verifyConsultSignature({ ...valid(), signature: `${valid().signature}00` })).toBe(false);
  });

  test('rejects a missing or malformed signature header', () => {
    expect(verifyConsultSignature({ ...valid(), signature: undefined })).toBe(false);
    expect(verifyConsultSignature({ ...valid(), signature: '' })).toBe(false);
    expect(
      verifyConsultSignature({ ...valid(), signature: valid().signature.replace('sha256=', '') })
    ).toBe(false);
  });

  test('rejects a missing or non-numeric timestamp', () => {
    expect(verifyConsultSignature({ ...valid(), timestamp: undefined })).toBe(false);
    expect(verifyConsultSignature({ ...valid(), timestamp: 'yesterday' })).toBe(false);
  });

  test('refuses everything when the secret is not configured', () => {
    expect(verifyConsultSignature({ ...valid(), secret: undefined })).toBe(false);
    expect(verifyConsultSignature({ ...valid(), secret: '' })).toBe(false);
    // Even a signature made with the empty string must not pass.
    const emptySigned = signConsultBody({ secret: '', timestamp: TS, rawBody: BODY });
    expect(verifyConsultSignature({ ...valid(), secret: '', signature: emptySigned })).toBe(false);
  });

  test('rejects when the body bytes changed (reordered keys)', () => {
    const reordered = Buffer.from('{"fields":[],"session_id":"s1"}');
    expect(verifyConsultSignature({ ...valid(), rawBody: reordered })).toBe(false);
  });

  test('rejects a body that is not raw bytes', () => {
    expect(verifyConsultSignature({ ...valid(), rawBody: { session_id: 's1' } })).toBe(false);
  });
});
