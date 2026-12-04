import { InMemoryRunner, Runner, isFinalResponse } from '@google/adk';
import { prepareScreeningContextV3 } from '@job-scout/core';
import { expect, it, vi } from 'vitest';
import { buildScreeningRequestV3, runScreeningV3Offline } from './index.ts';
import { accepted, groqProfile } from './test-fixtures/b1/basis.ts';
import { profile, syntheticBasis } from './test-fixtures/v3/inputs.ts';

it('rejects native termination observed beyond the absolute cleanup deadline', async () => {
  const request = accepted(
    buildScreeningRequestV3(
      accepted(prepareScreeningContextV3(profile, [syntheticBasis(0)])),
      groqProfile,
    ),
  );
  const text = JSON.stringify({
    results: [
      {
        id: 'p1',
        outcome: 'worth_exploring',
        links: [
          {
            relation: 'supports',
            profileRefs: ['direction:api', 'experience:api'],
            refs: ['d-1'],
          },
        ],
        conditionRefs: [],
        critical: [],
        technical: [],
      },
    ],
  });
  let now = 10;
  let sawTerminal = false;
  let nativeTerminated = false;
  const spy = vi
    .spyOn(InMemoryRunner.prototype, 'runAsync')
    .mockImplementation(function (this: InMemoryRunner, options) {
      const events = Runner.prototype.runAsync.call(this, options);
      const next = events.next.bind(events);
      vi.spyOn(events, 'next').mockImplementation(async (...args) => {
        const step = await next(...args);
        if (!step.done && isFinalResponse(step.value)) {
          sawTerminal = true;
        }
        if (step.done && sawTerminal) {
          nativeTerminated = true;
          now = 2_001;
        }
        return step;
      });
      return events;
    });
  try {
    const run = await runScreeningV3Offline({
      request,
      invoke: () => Promise.resolve({ kind: 'completion', parts: [{ text }] }),
      signal: new AbortController().signal,
      now: () => now,
      deadlineMs: 1_000,
      cleanupDeadlineMs: 2_000,
    });
    expect(nativeTerminated).toBe(true);
    expect(run).toMatchObject({
      disposition: 'cleanup_unconfirmed',
      cleanup: 'unconfirmed',
      completion: 'evidenced',
      decoded: {
        observations: [
          {
            id: 'p1',
            rawOutcome: 'worth_exploring',
            structuralValid: true,
            validation: { kind: 'unresolved' },
          },
        ],
      },
    });
  } finally {
    spy.mockRestore();
  }
});
