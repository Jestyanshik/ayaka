import assert from 'node:assert/strict';
import test from 'node:test';

import * as CONSTS from '../src/consts.js';
import {
  executeAutoRedeemAttempt,
  revalidateActiveGenshinCodes,
} from '../src/redeemer/autoRedeem.js';

const checkedAtBefore = '28.08.2026 08:00:00';
const checkedAtAfter = '29.08.2026 12:34:56';

function buildRow(overrides = {}) {
  return {
    rowNumber: 2,
    code: 'TESTCODE123',
    active: 'TRUE',
    redeemStatus: 'success',
    checkedAt: checkedAtBefore,
    ...overrides,
  };
}

async function runRevalidation({ row = buildRow(), result, error }) {
  const updates = [];
  const validationOptions = [];
  const logs = [];

  await revalidateActiveGenshinCodes(
    (message, level = 'INFO') => logs.push({ message, level }),
    {
      getRows: async () => [row],
      getValidationAccount: async () => ({ id: 'validation-account' }),
      validateCode: async (code, logToFile, options) => {
        validationOptions.push(options);
        if (error) {
          throw error;
        }
        return result;
      },
      updateRows: async (entries) => updates.push(...entries),
      now: () => new Date(2026, 7, 29, 12, 34, 56),
    },
  );

  return { updates, validationOptions, logs };
}

test('fresh validation bypasses terminal attempt cache and does not save its result', async () => {
  for (const cachedClassification of ['success', 'already_redeemed']) {
    let checkCalls = 0;
    let saveCalls = 0;
    let directCalls = 0;

    const attempt = await executeAutoRedeemAttempt({
      gameKey: 'genshin',
      gameType: CONSTS.Games.Genshin_Impact,
      account: { id: 'validation-account' },
      code: 'TESTCODE123',
      logPrefix: 'Test validation',
      freshValidation: true,
    }, {
      checkAttempt: async () => {
        checkCalls += 1;
        return {
          skip: true,
          entry: { classification: cachedClassification, status: 'terminal' },
        };
      },
      saveAttempt: async () => {
        saveCalls += 1;
      },
      redeemGenshin: async () => {
        directCalls += 1;
        return {
          classification: 'expired',
          retcode: -2001,
          result: { text: 'Redemption code expired.' },
        };
      },
    });

    assert.equal(checkCalls, 0, `${cachedClassification}: attempt cache must not be read`);
    assert.equal(saveCalls, 0, `${cachedClassification}: fresh result must not be saved to attempt cache`);
    assert.equal(directCalls, 1, `${cachedClassification}: direct path must run`);
    assert.equal(attempt.fromCache, false);
    assert.equal(attempt.requestPerformed, true);
    assert.equal(attempt.result.classification, 'expired');
  }
});

test('ordinary auto-redeem still uses terminal attempt deduplication', async () => {
  let directCalls = 0;
  let saveCalls = 0;

  const attempt = await executeAutoRedeemAttempt({
    gameKey: 'genshin',
    gameType: CONSTS.Games.Genshin_Impact,
    account: { id: 'validation-account' },
    code: 'TESTCODE123',
    logPrefix: 'Test auto-redeem',
  }, {
    checkAttempt: async () => ({
      skip: true,
      entry: {
        classification: 'success',
        status: 'terminal',
        text: 'previous success',
      },
    }),
    saveAttempt: async () => {
      saveCalls += 1;
    },
    redeemGenshin: async () => {
      directCalls += 1;
      throw new Error('Direct path must not run for a terminal duplicate.');
    },
  });

  assert.equal(attempt.skipped, true);
  assert.equal(attempt.fromCache, true);
  assert.equal(attempt.requestPerformed, false);
  assert.equal(attempt.result.classification, 'success');
  assert.equal(directCalls, 0);
  assert.equal(saveCalls, 0);
});

test('skipped no-request result is not marked cached and preserves validation timestamps', async () => {
  const attempt = await executeAutoRedeemAttempt({
    gameKey: 'genshin',
    gameType: CONSTS.Games.Genshin_Impact,
    account: {
      id: 'validation-account',
      accountStatus: 'reconnect_required',
      accountStatusDetails: 'Stored session requires reconnect.',
    },
    code: 'TESTCODE123',
    logPrefix: 'Test validation',
    freshValidation: true,
  }, {
    checkAttempt: async () => {
      throw new Error('Attempt cache must not be checked.');
    },
    saveAttempt: async () => {
      throw new Error('Attempt cache must not be written.');
    },
    redeemGenshin: async () => {
      throw new Error('Direct path must not run for reconnect_required.');
    },
  });

  assert.equal(attempt.skipped, true);
  assert.equal(attempt.fromCache, false);
  assert.equal(attempt.requestPerformed, false);

  const { updates } = await runRevalidation({
    result: {
      classification: attempt.result.classification,
      text: attempt.result.result.text,
      requestPerformed: attempt.requestPerformed,
      cached: attempt.fromCache,
    },
  });

  assert.deepEqual(updates, [{
    rowNumber: 2,
    active: 'TRUE',
    redeemStatus: 'success',
    checkedAt: checkedAtBefore,
    postReason: 'validation_error: Stored session requires reconnect.',
  }]);
});

test('daily Genshin revalidation requests fresh validation', async () => {
  const { validationOptions } = await runRevalidation({
    result: {
      classification: 'success',
      text: 'OK',
      requestPerformed: true,
      cached: false,
    },
  });

  assert.deepEqual(validationOptions, [{ freshValidation: true }]);
});

test('cached success does not update the sheet during revalidation', async () => {
  const { updates, logs } = await runRevalidation({
    result: {
      classification: 'success',
      text: 'previous success',
      requestPerformed: false,
      cached: true,
    },
  });

  assert.deepEqual(updates, []);
  assert.ok(logs.some(({ message }) => message.includes('ignored cached result')));
});

test('cached already_redeemed does not update the sheet during revalidation', async () => {
  const { updates } = await runRevalidation({
    result: {
      classification: 'already_redeemed',
      text: 'previous result',
      requestPerformed: false,
      cached: true,
    },
  });

  assert.deepEqual(updates, []);
});

test('fresh expired marks the code inactive and advances Checked at', async () => {
  const { updates } = await runRevalidation({
    result: {
      classification: 'expired',
      text: 'Redemption code expired.',
      requestPerformed: true,
      cached: false,
    },
  });

  assert.deepEqual(updates, [{
    rowNumber: 2,
    active: 'FALSE',
    redeemStatus: 'expired',
    checkedAt: checkedAtAfter,
    postReason: 'validation_expired: Redemption code expired.',
  }]);
});

test('fresh success marks the code active and advances Checked at', async () => {
  const { updates } = await runRevalidation({
    row: buildRow({ active: '', redeemStatus: 'unknown' }),
    result: {
      classification: 'success',
      text: 'OK',
      requestPerformed: true,
      cached: false,
    },
  });

  assert.deepEqual(updates, [{
    rowNumber: 2,
    active: 'TRUE',
    redeemStatus: 'success',
    checkedAt: checkedAtAfter,
    postReason: '',
  }]);
});

test('fresh already_redeemed preserves Active instead of confirming TRUE', async () => {
  const unknownBefore = await runRevalidation({
    row: buildRow({ active: '', redeemStatus: 'unknown' }),
    result: {
      classification: 'already_redeemed',
      text: 'Already redeemed.',
      requestPerformed: true,
      cached: false,
    },
  });

  assert.deepEqual(unknownBefore.updates, [{
    rowNumber: 2,
    active: '',
    redeemStatus: 'already_redeemed',
    checkedAt: checkedAtAfter,
    postReason: 'validation_ambiguous_already_redeemed: Already redeemed.',
  }]);

  const activeBefore = await runRevalidation({
    result: {
      classification: 'already_redeemed',
      text: 'Already redeemed.',
      requestPerformed: true,
      cached: false,
    },
  });

  assert.equal(activeBefore.updates[0].active, 'TRUE');
});

test('exception preserves Active, Redeem status, and Checked at', async () => {
  const { updates } = await runRevalidation({
    row: buildRow({ redeemStatus: '' }),
    error: new Error('network failed'),
  });

  assert.deepEqual(updates, [{
    rowNumber: 2,
    active: 'TRUE',
    redeemStatus: '',
    checkedAt: checkedAtBefore,
    postReason: 'validation_error: network failed',
  }]);
});

test('fresh unknown result preserves Active but advances Checked at', async () => {
  const { updates } = await runRevalidation({
    result: {
      classification: 'unknown',
      text: 'Unexpected response.',
      requestPerformed: true,
      cached: false,
    },
  });

  assert.equal(updates[0].active, 'TRUE');
  assert.equal(updates[0].redeemStatus, 'unknown');
  assert.equal(updates[0].checkedAt, checkedAtAfter);
});
