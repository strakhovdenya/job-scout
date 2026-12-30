import { describe, expect, it } from 'vitest';
import {
  createIngestionCommand,
  feedOpportunityCost,
  observationCost,
  reserveStorage,
  withIngestionOpportunity,
} from './command-resources.ts';

describe('feedOpportunityCost and reserveStorage', () => {
  it('reserves full base overhead when pageSize is 0', () => {
    expect(feedOpportunityCost(0)).toEqual({
      reads: 44,
      writes: 20,
      deletes: 0,
    });
  });

  it('allows variable-size observation batches to reserve directly outside the opportunity hold', async () => {
    const command = createIngestionCommand(10_000, true);
    const pendingBatchSize = await withIngestionOpportunity(command, 0, () =>
      Promise.resolve(18),
    );
    expect(pendingBatchSize).toBe(18);

    const hold = reserveStorage(
      command,
      'work',
      observationCost(pendingBatchSize ?? 0),
      true,
    );
    expect(hold).not.toBeNull();
    expect(() => {
      hold?.charge(observationCost(18));
    }).not.toThrow();
    hold?.releaseUnused();
  });
});
