/**
 * Client for the external consult service's token endpoint
 * (POST {CONSULT_API_URL}/v1/rooms/{room}/token, Bearer CONSULT_API_SECRET).
 *
 * Every failure is mapped to a ConsultServiceError with a fixed, generic
 * message: the secret, the request body and the service's response body never
 * reach the error, the logs or the app.
 */

const config = require('../config/environment');

const REQUEST_TIMEOUT_MS = 10 * 1000;
const TOKEN_TTL_MINUTES = 120;
const MAX_NAME_LENGTH = 80;

class ConsultServiceError extends Error {
  /** @param {'not_configured'|'timeout'|'network'|'http'} reason */
  constructor(reason) {
    super('Video service is unavailable');
    this.name = 'ConsultServiceError';
    this.reason = reason;
  }
}

/**
 * Asks the consult service for connection details for one participant.
 * Body per the service contract (BACKEND_INTEGRATION.md): `ai_consent` is always
 * sent as a boolean, false unless the patient said yes (the dietician sends
 * false). `name` is the display name, capped at the service's 80 characters.
 * Resolves to the service's `{ url, token, room, expires_at }` unchanged.
 *
 * @param {Object} args
 * @param {string} args.room     room name (the ConsultationSession id)
 * @param {string} args.identity `user-<id>` or `dietician-<id>`
 * @param {string} [args.name]   display name shown in the call and on the record
 * @param {'user'|'dietician'} args.role
 * @param {boolean} [args.aiConsent]
 */
async function requestRoomToken({ room, identity, name, role, aiConsent }) {
  const { apiUrl, apiSecret } = config.consult;
  if (!apiUrl || !apiSecret) throw new ConsultServiceError('not_configured');

  const body = {
    identity,
    name: typeof name === 'string' ? name.trim().slice(0, MAX_NAME_LENGTH) : '',
    role,
    ai_consent: aiConsent === true,
    ttl_minutes: TOKEN_TTL_MINUTES,
  };

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  try {
    const response = await fetch(
      `${apiUrl.replace(/\/+$/, '')}/v1/rooms/${encodeURIComponent(room)}/token`,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${apiSecret}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(body),
        signal: controller.signal,
      }
    );
    if (!response.ok) throw new ConsultServiceError('http');
    const data = await response.json();
    if (!data?.url || !data?.token) throw new ConsultServiceError('http');
    return data;
  } catch (err) {
    if (err instanceof ConsultServiceError) throw err;
    throw new ConsultServiceError(err?.name === 'AbortError' ? 'timeout' : 'network');
  } finally {
    clearTimeout(timer);
  }
}

module.exports = { requestRoomToken, ConsultServiceError, REQUEST_TIMEOUT_MS, TOKEN_TTL_MINUTES };
