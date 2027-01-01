import type { DocumentSnapshot } from '@google-cloud/firestore';
import { describe, expect, it } from 'vitest';
import { IngestionRepositoryError } from './contracts.ts';
import { readControl } from './documents.ts';

const DATASET_ID = '3173e788-c529-4027-84c6-b3957b8651fb';

// readControl only inspects snapshot.exists and snapshot.data(), so a minimal
// structural double avoids requiring a live Firestore client in unit tests.
function makeControlSnapshot(
  data: Record<string, unknown> | null,
): DocumentSnapshot {
  return {
    id: 'worker',
    exists: data !== null,
    data: () => data ?? undefined,
  } as unknown as DocumentSnapshot;
}

const baseControl = {
  datasetId: DATASET_ID,
  generation: 2,
  cleanup: { kind: 'clear' },
  lease: null,
  activeRunId: null,
  firstAdmittedRunId: null,
  pilotFingerprint: null,
  admittedSlotMask: 0,
};

describe('readControl', () => {
  it('defaults missing lever fields when reading legacy ingestionControl documents', () => {
    // Pre-existing 4-source document (jobicy, himalayas, greenhouse, ashby) without lever
    const legacyFourSource = readControl(
      makeControlSnapshot({
        ...baseControl,
        retainedCounts: {
          jobicy: 12,
          himalayas: 5,
          greenhouse: 18,
          ashby: 7,
        },
        deletionGaps: {
          jobicy: false,
          himalayas: true,
          greenhouse: false,
          ashby: true,
        },
      }),
    );

    expect(legacyFourSource).not.toBeNull();
    expect(legacyFourSource?.retainedCounts).toStrictEqual({
      jobicy: 12,
      himalayas: 5,
      greenhouse: 18,
      ashby: 7,
      lever: 0,
    });
    expect(legacyFourSource?.deletionGaps).toStrictEqual({
      jobicy: false,
      himalayas: true,
      greenhouse: false,
      ashby: true,
      lever: false,
    });

    // Older 2-source and 3-source legacy documents also default lever to 0 / false
    const legacyTwoSource = readControl(
      makeControlSnapshot({
        ...baseControl,
        retainedCounts: { jobicy: 3, himalayas: 1 },
        deletionGaps: { jobicy: false, himalayas: false },
      }),
    );
    expect(legacyTwoSource?.retainedCounts).toStrictEqual({
      jobicy: 3,
      himalayas: 1,
      greenhouse: 0,
      ashby: 0,
      lever: 0,
    });
    expect(legacyTwoSource?.deletionGaps).toStrictEqual({
      jobicy: false,
      himalayas: false,
      greenhouse: false,
      ashby: false,
      lever: false,
    });

    const legacyThreeSource = readControl(
      makeControlSnapshot({
        ...baseControl,
        retainedCounts: { jobicy: 3, himalayas: 1, greenhouse: 9 },
        deletionGaps: { jobicy: false, himalayas: false, greenhouse: true },
      }),
    );
    expect(legacyThreeSource?.retainedCounts).toStrictEqual({
      jobicy: 3,
      himalayas: 1,
      greenhouse: 9,
      ashby: 0,
      lever: 0,
    });
    expect(legacyThreeSource?.deletionGaps).toStrictEqual({
      jobicy: false,
      himalayas: false,
      greenhouse: true,
      ashby: false,
      lever: false,
    });

    // Preserves explicit lever values when present
    const withExplicitLever = readControl(
      makeControlSnapshot({
        ...baseControl,
        retainedCounts: {
          jobicy: 1,
          himalayas: 2,
          greenhouse: 3,
          ashby: 4,
          lever: 42,
        },
        deletionGaps: {
          jobicy: false,
          himalayas: false,
          greenhouse: false,
          ashby: false,
          lever: true,
        },
      }),
    );
    expect(withExplicitLever?.retainedCounts).toStrictEqual({
      jobicy: 1,
      himalayas: 2,
      greenhouse: 3,
      ashby: 4,
      lever: 42,
    });
    expect(withExplicitLever?.deletionGaps).toStrictEqual({
      jobicy: false,
      himalayas: false,
      greenhouse: false,
      ashby: false,
      lever: true,
    });

    // Rejects out-of-range retainedCounts.lever (> 2_800) and non-boolean deletionGaps.lever
    expect(() =>
      readControl(
        makeControlSnapshot({
          ...baseControl,
          retainedCounts: {
            jobicy: 0,
            himalayas: 0,
            greenhouse: 0,
            ashby: 0,
            lever: 2_801,
          },
          deletionGaps: {
            jobicy: false,
            himalayas: false,
            greenhouse: false,
            ashby: false,
            lever: false,
          },
        }),
      ),
    ).toThrow(IngestionRepositoryError);

    expect(() =>
      readControl(
        makeControlSnapshot({
          ...baseControl,
          retainedCounts: {
            jobicy: 0,
            himalayas: 0,
            greenhouse: 0,
            ashby: 0,
            lever: 1,
          },
          deletionGaps: {
            jobicy: false,
            himalayas: false,
            greenhouse: false,
            ashby: false,
            lever: 'yes',
          },
        }),
      ),
    ).toThrow(IngestionRepositoryError);
  });
});
