import { createRefusedEmailLog, NOT_AN_ADDRESS, REFUSED_EMAIL_MESSAGE } from './refusedEmails';

describe('createRefusedEmailLog', () => {
  it('logs each address once (case and surrounding blanks ignored), with its source, through logField', () => {
    const logger = { warn: jest.fn() };
    const log = createRefusedEmailLog('directory', logger);
    log(' John-@example.com ');
    log('john-@EXAMPLE.com');
    log('a\u202Eb-@example.com');
    expect(logger.warn.mock.calls).toEqual([
      [REFUSED_EMAIL_MESSAGE, { source: 'directory', email: 'john-@example.com' }],
      [REFUSED_EMAIL_MESSAGE, { source: 'directory', email: 'a b-@example.com' }],
    ]);
  });

  it.each(['Doe, Jane (Finance) +33 6 00', 'Jane <jane@example.com>', 'a@b@example.com', 'nobody', 'a\nb@example.com'])(
    'logs a value without an address shape (%j) as a fixed marker, never as it is',
    raw => {
      const logger = { warn: jest.fn() };
      createRefusedEmailLog('directory', logger)(raw);
      expect(logger.warn.mock.calls).toEqual([[REFUSED_EMAIL_MESSAGE, { source: 'directory', email: NOT_AN_ADDRESS }]]);
    },
  );

  it('ignores blanks and non-strings, and does nothing without a logger', () => {
    const logger = { warn: jest.fn() };
    const log = createRefusedEmailLog('identity', logger);
    log('');
    log('   ');
    log(undefined);
    log(42);
    expect(logger.warn).not.toHaveBeenCalled();
    expect(() => createRefusedEmailLog('identity')('x-@example.com')).not.toThrow();
  });

  it('remembers at most 1000 addresses: the oldest is forgotten and logged again', () => {
    const logger = { warn: jest.fn() };
    const log = createRefusedEmailLog('notifications', logger);
    for (let i = 0; i < 1001; i++) log(`u${i}-@example.com`);
    expect(logger.warn).toHaveBeenCalledTimes(1001);
    log('u1000-@example.com');
    log('u1-@example.com');
    expect(logger.warn).toHaveBeenCalledTimes(1001);
    log('u0-@example.com');
    expect(logger.warn).toHaveBeenCalledTimes(1002);
  });
});
