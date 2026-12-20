import assert from 'node:assert/strict';
import test from 'node:test';
import { assertCompletedA2UPayment } from './pi-a2u-validation.js';

const expected = {
  identifier: 'payment-1',
  userUid: 'user-1',
  amount: 2.5,
  txid: 'tx-1',
};

function payment(overrides: Record<string, unknown> = {}) {
  return {
    identifier: expected.identifier,
    user_uid: expected.userUid,
    amount: expected.amount,
    direction: 'app_to_user',
    network: 'Pi Testnet',
    status: {
      developer_completed: true,
      transaction_verified: true,
      cancelled: false,
      user_cancelled: false,
    },
    transaction: { txid: expected.txid, verified: true },
    ...overrides,
  };
}

test('accepts a completed payment matching the stored payout', () => {
  assert.doesNotThrow(() => assertCompletedA2UPayment(payment(), expected));
  assert.doesNotThrow(() => assertCompletedA2UPayment(
    payment({ network: 'Pi Network' }),
    { ...expected, expectedNetwork: 'Pi Network' },
  ));
});

test('rejects a payment on the wrong network or for another payout', () => {
  assert.throws(() => assertCompletedA2UPayment(payment({ network: 'Pi Network' }), expected));
  assert.throws(() => assertCompletedA2UPayment(
    payment({ network: 'Pi Testnet' }),
    { ...expected, expectedNetwork: 'Pi Network' },
  ));
  assert.throws(() => assertCompletedA2UPayment(payment({ user_uid: 'other-user' }), expected));
});

test('rejects an unverified, cancelled, or mismatched transaction', () => {
  assert.throws(() => assertCompletedA2UPayment(payment({
    status: { developer_completed: true, transaction_verified: false, cancelled: false, user_cancelled: false },
  }), expected));
  assert.throws(() => assertCompletedA2UPayment(payment({
    status: { developer_completed: false, transaction_verified: true, cancelled: true, user_cancelled: false },
  }), expected));
  assert.throws(() => assertCompletedA2UPayment(payment({
    transaction: { txid: 'other-tx', verified: true },
  }), expected));
});
