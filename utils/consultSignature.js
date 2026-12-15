/**
 * Verifies the signature on a consult service webhook delivery:
 *   X-Consult-Signature = "sha256=" + hex(HMAC-SHA256(secret, `${timestamp}.${rawBody}`))
 * over the raw request bytes (never a re-serialised body), compared in
 * constant time, with the timestamp (Unix seconds, from X-Consult-Timestamp)
 * within 300 seconds of now in either direction. A missing secret refuses
 * every delivery.
 */

const crypto = require('crypto');

const MAX_SKEW_SECONDS = 300;
const PREFIX = 'sha256=';

/**
 * @param {Object} args
 * @param {string|undefined} args.secret     webhook secret
 * @param {string|undefined} args.timestamp  X-Consult-Timestamp header
 * @param {string|undefined} args.signature  X-Consult-Signature header
 * @param {Buffer} args.rawBody              the request body bytes as received
 * @param {number} [args.now]                epoch milliseconds, for tests
 * @returns {boolean}
 */
function verifyConsultSignature({ secret, timestamp, signature, rawBody, now = Date.now() }) {
  if (!secret) return false;
  if (typeof signature !== 'string' || !signature.startsWith(PREFIX)) return false;
  if (typeof timestamp !== 'string' || !/^\d{1,12}$/.test(timestamp)) return false;
  if (!Buffer.isBuffer(rawBody)) return false;

  if (Math.abs(now / 1000 - Number(timestamp)) > MAX_SKEW_SECONDS) return false;

  const expected = Buffer.from(
    PREFIX + crypto.createHmac('sha256', secret).update(`${timestamp}.`).update(rawBody).digest('hex')
  );
  const provided = Buffer.from(signature);
  if (provided.length !== expected.length) return false;
  return crypto.timingSafeEqual(provided, expected);
}

/** Header value the consult service would send. Used by tests and tooling. */
function signConsultBody({ secret, timestamp, rawBody }) {
  return (
    PREFIX + crypto.createHmac('sha256', secret).update(`${timestamp}.`).update(rawBody).digest('hex')
  );
}

module.exports = { verifyConsultSignature, signConsultBody, MAX_SKEW_SECONDS };
