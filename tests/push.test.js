// Confirms utils/push.js degrades gracefully (same convention as
// utils/redisClient.js) when FCM_SERVICE_ACCOUNT_BASE64 isn't configured.
// A developer's .env may supply the variable (config/environment.js loads it
// with dotenv), so the test blanks it itself and reloads the module rather than
// relying on the environment. It is blanked, not deleted, because dotenv would
// refill a deleted key from .env.

describe('utils/push (unconfigured)', () => {
  let push;
  let savedServiceAccount;

  beforeAll(() => {
    savedServiceAccount = process.env.FCM_SERVICE_ACCOUNT_BASE64;
    process.env.FCM_SERVICE_ACCOUNT_BASE64 = '';
    jest.resetModules();
    push = require('../utils/push');
  });

  afterAll(() => {
    if (savedServiceAccount === undefined) {
      delete process.env.FCM_SERVICE_ACCOUNT_BASE64;
    } else {
      process.env.FCM_SERVICE_ACCOUNT_BASE64 = savedServiceAccount;
    }
  });

  test('isEnabled() is false with no FCM_SERVICE_ACCOUNT_BASE64 configured', () => {
    expect(push.isEnabled()).toBe(false);
  });

  test('sendPushToTokens resolves without throwing and calls no callback', async () => {
    const onInvalidToken = jest.fn();
    await expect(
      push.sendPushToTokens(['fake-token'], { title: 't', body: 'b' }, onInvalidToken)
    ).resolves.toBeUndefined();
    expect(onInvalidToken).not.toHaveBeenCalled();
  });

  test('sendPushToTokens is a no-op for an empty token list', async () => {
    await expect(push.sendPushToTokens([], { title: 't', body: 'b' })).resolves.toBeUndefined();
  });
});
