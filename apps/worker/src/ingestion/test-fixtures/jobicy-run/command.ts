import type { CommandResources, OperationCost } from '@job-scout/firestore';
import { vi } from 'vitest';

export const ordinaryCredit = { reads: 24_936, writes: 5_984, deletes: 3_000 };
export const noCost = { reads: 0, writes: 0, deletes: 0 };

export function trackedCommand(deadlineMs: number) {
  const command = {
    deadlineMs,
    used: { ...noCost },
    held: { ...noCost },
    tryReserve: vi.fn<CommandResources['tryReserve']>(),
  };
  const resources = ['reads', 'writes', 'deletes'] as const;
  command.tryReserve.mockImplementation((bucket, bound) => {
    const capacity =
      bucket === 'work'
        ? ordinaryCredit
        : { reads: 25_000, writes: 6_000, deletes: 3_000 };
    if (
      resources.some(
        (name) =>
          command.used[name] + command.held[name] + bound[name] >
          capacity[name],
      )
    ) {
      return null;
    }
    const remaining = { ...bound };
    for (const name of resources) {
      command.held[name] += remaining[name];
    }
    let open = true;
    return {
      charge(cost: OperationCost) {
        if (
          !open ||
          resources.some(
            (name) => cost[name] > remaining[name] || cost[name] < 0,
          )
        ) {
          throw new Error('Work exceeded its fixture hold');
        }
        for (const name of resources) {
          remaining[name] -= cost[name];
          command.held[name] -= cost[name];
          command.used[name] += cost[name];
        }
      },
      releaseUnused() {
        if (open) {
          for (const name of resources) {
            command.held[name] -= remaining[name];
          }
          open = false;
        }
      },
    };
  });
  return command;
}
