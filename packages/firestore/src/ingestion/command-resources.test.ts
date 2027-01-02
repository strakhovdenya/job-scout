import { describe, expect, it } from 'vitest';
import {
  INGESTION_COMMAND_LIMIT,
  INGESTION_FINALIZATION_RESERVE,
  createIngestionCommand,
  feedOpportunityCost,
  observationCost,
  operationCost,
  reserveStorage,
  withIngestionOpportunity,
} from './command-resources.ts';
import { fixtureCommand } from './test-fixtures/transaction-io.ts';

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

  it('exports unified command limits and keeps fixtureCommand aligned with production caps', () => {
    const expectedLimit = operationCost(25_000, 6_000, 3_000);
    const expectedFinalizationReserve = operationCost(64, 16, 0);
    const expectedWorkCap = operationCost(
      expectedLimit.reads - expectedFinalizationReserve.reads,
      expectedLimit.writes - expectedFinalizationReserve.writes,
      expectedLimit.deletes - expectedFinalizationReserve.deletes,
    );

    expect(INGESTION_COMMAND_LIMIT).toEqual(expectedLimit);
    expect(Object.isFrozen(INGESTION_COMMAND_LIMIT)).toBe(true);
    expect(INGESTION_FINALIZATION_RESERVE).toEqual(expectedFinalizationReserve);
    expect(Object.isFrozen(INGESTION_FINALIZATION_RESERVE)).toBe(true);
    expect(expectedWorkCap).toEqual({
      reads: 24_936,
      writes: 5_984,
      deletes: 3_000,
    });

    for (const command of [
      createIngestionCommand(10_000, true),
      fixtureCommand(),
    ]) {
      expect(
        command.tryReserve('work', operationCost(expectedWorkCap.reads + 1)),
      ).toBeNull();
      expect(
        command.tryReserve(
          'work',
          operationCost(0, expectedWorkCap.writes + 1),
        ),
      ).toBeNull();
      expect(
        command.tryReserve(
          'work',
          operationCost(0, 0, expectedWorkCap.deletes + 1),
        ),
      ).toBeNull();

      const workHold = command.tryReserve('work', expectedWorkCap);
      expect(workHold).not.toBeNull();
      expect(
        command.tryReserve(
          'finalization',
          operationCost(expectedFinalizationReserve.reads + 1),
        ),
      ).toBeNull();
      expect(
        command.tryReserve(
          'finalization',
          operationCost(0, expectedFinalizationReserve.writes + 1),
        ),
      ).toBeNull();

      const finalizationHold = command.tryReserve(
        'finalization',
        expectedFinalizationReserve,
      );
      expect(finalizationHold).not.toBeNull();

      finalizationHold?.releaseUnused();
      workHold?.releaseUnused();
    }
  });
});
