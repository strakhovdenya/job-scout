import { describe, expect, it } from 'vitest';
import { aggregateCountReadCost, createQueryMeter } from './transaction.ts';
import type { OperationCost, OperationHold } from './contracts.ts';

function recordingHold(): {
  hold: OperationHold;
  charges: OperationCost[];
} {
  const charges: OperationCost[] = [];
  return {
    charges,
    hold: {
      charge(cost) {
        charges.push(cost);
      },
      releaseUnused() {
        // Not needed for meter billing assertions.
      },
    },
  };
}

describe('aggregateCountReadCost', () => {
  it('bills at least 1 read and rounds up per 1,000 index entries', () => {
    expect(aggregateCountReadCost(0)).toBe(1);
    expect(aggregateCountReadCost(1)).toBe(1);
    expect(aggregateCountReadCost(1_000)).toBe(1);
    expect(aggregateCountReadCost(1_001)).toBe(2);
    expect(aggregateCountReadCost(2_800)).toBe(3);
    expect(aggregateCountReadCost(14_000)).toBe(14);
  });
});

describe('createQueryMeter.count', () => {
  it('charges actual aggregation read cost on normal completion', async () => {
    const { hold, charges } = recordingHold();
    const meter = createQueryMeter(hold);

    const count = await meter.count(2_800, () => Promise.resolve(15));
    meter.close();

    expect(count).toBe(15);
    expect(charges).toEqual([{ reads: 1, writes: 0, deletes: 0 }]);
  });

  it('charges worst-case cost when closed while pending and never double-charges', async () => {
    const { hold, charges } = recordingHold();
    const meter = createQueryMeter(hold);

    let resolvePending: ((value: number) => void) | undefined;
    const pending = new Promise<number>((resolve) => {
      resolvePending = resolve;
    });

    const resultPromise = meter.count(2_800, () => pending);
    meter.close();

    expect(charges).toEqual([{ reads: 3, writes: 0, deletes: 0 }]);

    resolvePending?.(10);
    await expect(resultPromise).resolves.toBe(10);
    expect(charges).toEqual([{ reads: 3, writes: 0, deletes: 0 }]);
  });

  it('charges worst-case cost when the aggregation query rejects', async () => {
    const { hold, charges } = recordingHold();
    const meter = createQueryMeter(hold);

    await expect(
      meter.count(14_000, () => Promise.reject(new Error('network failure'))),
    ).rejects.toThrow('network failure');
    meter.close();

    expect(charges).toEqual([{ reads: 14, writes: 0, deletes: 0 }]);
  });
});
