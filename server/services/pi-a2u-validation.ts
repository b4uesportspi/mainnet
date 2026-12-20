interface A2UPayment {
  identifier: string;
  user_uid: string;
  amount: number;
  direction: string;
  network: string;
  status: {
    developer_completed: boolean;
    transaction_verified: boolean;
    cancelled: boolean;
    user_cancelled: boolean;
  };
  transaction: {
    txid: string;
    verified: boolean;
  } | null;
}

interface ExpectedA2UPayment {
  identifier: string;
  userUid: string;
  amount: number;
  txid: string;
  expectedNetwork?: 'Pi Testnet' | 'Pi Network';
}

export function assertCompletedA2UPayment(
  payment: unknown,
  expected: ExpectedA2UPayment,
): asserts payment is A2UPayment {
  if (!payment || typeof payment !== 'object') {
    throw new Error('Pi returned an invalid A2U payment response');
  }

  const expectedNetwork = expected.expectedNetwork || 'Pi Testnet';
  const candidate = payment as Partial<A2UPayment>;
  if (
    candidate.identifier !== expected.identifier ||
    candidate.user_uid !== expected.userUid ||
    candidate.direction !== 'app_to_user' ||
    candidate.network !== expectedNetwork ||
    !Number.isFinite(Number(candidate.amount)) ||
    Math.abs(Number(candidate.amount) - expected.amount) > 0.00000001
  ) {
    throw new Error('Pi A2U payment details do not match the stored payout');
  }

  if (
    candidate.status?.cancelled ||
    candidate.status?.user_cancelled ||
    candidate.status?.developer_completed !== true ||
    candidate.status?.transaction_verified !== true ||
    candidate.transaction?.verified !== true ||
    candidate.transaction.txid !== expected.txid
  ) {
    throw new Error('Pi has not verified and completed the A2U payment');
  }
}
