const config = require('../config/environment');
const {
  requestRoomToken,
  ConsultServiceError,
  REQUEST_TIMEOUT_MS,
} = require('../utils/consultClient');

const SECRET = 'consult-api-secret-value';
const TOKEN_RESPONSE = {
  url: 'wss://video.example.test',
  token: 'jwt-token',
  room: 'room1',
  expires_at: '2026-01-01T00:00:00Z',
};
const okResponse = (body = TOKEN_RESPONSE) => ({ ok: true, status: 200, json: async () => body });

const caught = async (promise) => promise.then(() => null, (e) => e);

describe('consultClient.requestRoomToken', () => {
  let originalFetch;
  let originalConsult;

  beforeEach(() => {
    originalFetch = global.fetch;
    originalConsult = config.consult;
    config.consult = { ...originalConsult, apiUrl: 'https://consult.example.test/', apiSecret: SECRET };
  });

  afterEach(() => {
    global.fetch = originalFetch;
    config.consult = originalConsult;
    jest.useRealTimers();
  });

  test('posts to the room token endpoint with the bearer secret and returns the body unchanged', async () => {
    global.fetch = jest.fn().mockResolvedValue(okResponse());

    const result = await requestRoomToken({
      room: 'abc123',
      identity: 'user-1',
      name: 'Anna Schmidt',
      role: 'user',
      aiConsent: true,
    });

    expect(result).toEqual(TOKEN_RESPONSE);
    const [url, init] = global.fetch.mock.calls[0];
    expect(url).toBe('https://consult.example.test/v1/rooms/abc123/token');
    expect(init.method).toBe('POST');
    expect(init.headers.Authorization).toBe(`Bearer ${SECRET}`);
    expect(JSON.parse(init.body)).toEqual({
      identity: 'user-1',
      name: 'Anna Schmidt',
      role: 'user',
      ai_consent: true,
      ttl_minutes: 120,
    });
  });

  test('sends ai_consent false unless it is exactly true', async () => {
    global.fetch = jest.fn().mockResolvedValue(okResponse());

    await requestRoomToken({ room: 'abc123', identity: 'dietician-1', name: 'Dr. Rao', role: 'dietician' });
    await requestRoomToken({ room: 'abc123', identity: 'user-1', name: 'A', role: 'user', aiConsent: 'yes' });

    const bodies = global.fetch.mock.calls.map(([, init]) => JSON.parse(init.body));
    expect(bodies.map((b) => b.ai_consent)).toEqual([false, false]);
  });

  test('trims the name and caps it at the service limit of 80 characters', async () => {
    global.fetch = jest.fn().mockResolvedValue(okResponse());

    await requestRoomToken({ room: 'abc123', identity: 'user-1', name: `  ${'n'.repeat(100)}`, role: 'user' });

    expect(JSON.parse(global.fetch.mock.calls[0][1].body).name).toBe('n'.repeat(80));
  });

  test('sends an empty name when none is given', async () => {
    global.fetch = jest.fn().mockResolvedValue(okResponse());

    await requestRoomToken({ room: 'abc123', identity: 'user-1', role: 'user' });

    expect(JSON.parse(global.fetch.mock.calls[0][1].body).name).toBe('');
  });

  test('maps a non-2xx answer to a generic error without the response body or secret', async () => {
    global.fetch = jest.fn().mockResolvedValue({
      ok: false,
      status: 500,
      json: async () => ({ detail: 'internal stack trace' }),
      text: async () => 'internal stack trace',
    });

    const err = await caught(requestRoomToken({ room: 'r', identity: 'user-1', role: 'user' }));

    expect(err).toBeInstanceOf(ConsultServiceError);
    expect(err.reason).toBe('http');
    expect(err.message).not.toContain(SECRET);
    expect(err.message).not.toContain('stack trace');
  });

  test('maps a 2xx answer without url and token to an error', async () => {
    global.fetch = jest.fn().mockResolvedValue(okResponse({ room: 'r' }));

    const err = await caught(requestRoomToken({ room: 'r', identity: 'user-1', role: 'user' }));

    expect(err).toBeInstanceOf(ConsultServiceError);
    expect(err.reason).toBe('http');
  });

  test('maps a network failure to a generic error that hides the cause', async () => {
    global.fetch = jest
      .fn()
      .mockRejectedValue(new Error(`connect ECONNREFUSED https://consult.example.test ${SECRET}`));

    const err = await caught(requestRoomToken({ room: 'r', identity: 'user-1', role: 'user' }));

    expect(err).toBeInstanceOf(ConsultServiceError);
    expect(err.reason).toBe('network');
    expect(err.message).not.toContain(SECRET);
    expect(err.message).not.toContain('ECONNREFUSED');
  });

  test('aborts after the timeout and reports it', async () => {
    jest.useFakeTimers();
    global.fetch = jest.fn(
      (url, init) =>
        new Promise((resolve, reject) => {
          init.signal.addEventListener('abort', () => {
            const abortError = new Error('The operation was aborted');
            abortError.name = 'AbortError';
            reject(abortError);
          });
        })
    );

    const pending = caught(requestRoomToken({ room: 'r', identity: 'user-1', role: 'user' }));
    await jest.advanceTimersByTimeAsync(REQUEST_TIMEOUT_MS);
    const err = await pending;

    expect(REQUEST_TIMEOUT_MS).toBe(10000);
    expect(err).toBeInstanceOf(ConsultServiceError);
    expect(err.reason).toBe('timeout');
  });

  test('refuses without calling fetch when the service is not configured', async () => {
    config.consult = { ...originalConsult, apiUrl: undefined, apiSecret: undefined };
    global.fetch = jest.fn();

    const err = await caught(requestRoomToken({ room: 'r', identity: 'user-1', role: 'user' }));

    expect(err.reason).toBe('not_configured');
    expect(global.fetch).not.toHaveBeenCalled();
  });
});
