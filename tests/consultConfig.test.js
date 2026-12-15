// config/environment.js reads CONSULT_* once at load, so each case sets the
// env var and re-requires the module. dotenv is stubbed so a developer's local
// .env cannot change the result.
const loadConfig = (aiEnabled) => {
  if (aiEnabled === undefined) {
    delete process.env.CONSULT_AI_ENABLED;
  } else {
    process.env.CONSULT_AI_ENABLED = aiEnabled;
  }
  jest.resetModules();
  jest.doMock('dotenv', () => ({ config: jest.fn() }));
  return require('../config/environment');
};

describe('config.consult', () => {
  const original = process.env.CONSULT_AI_ENABLED;

  afterAll(() => {
    if (original === undefined) delete process.env.CONSULT_AI_ENABLED;
    else process.env.CONSULT_AI_ENABLED = original;
  });

  test('aiEnabled is false by default', () => {
    expect(loadConfig(undefined).consult.aiEnabled).toBe(false);
  });

  test.each(['TRUE', 'True', '1', 'yes', 'false', ''])('aiEnabled is false for %p', (value) => {
    expect(loadConfig(value).consult.aiEnabled).toBe(false);
  });

  test('aiEnabled is true only for the string "true"', () => {
    expect(loadConfig('true').consult.aiEnabled).toBe(true);
  });

  test('reads the service url and both secrets from the environment', () => {
    process.env.CONSULT_API_URL = 'https://consult.example.test';
    process.env.CONSULT_API_SECRET = 'api-secret';
    process.env.CONSULT_RECORDS_WEBHOOK_SECRET = 'hook-secret';
    const { consult } = loadConfig(undefined);
    expect(consult.apiUrl).toBe('https://consult.example.test');
    expect(consult.apiSecret).toBe('api-secret');
    expect(consult.webhookSecret).toBe('hook-secret');
    delete process.env.CONSULT_API_URL;
    delete process.env.CONSULT_API_SECRET;
    delete process.env.CONSULT_RECORDS_WEBHOOK_SECRET;
  });
});
