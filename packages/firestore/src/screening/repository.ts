import {
  hashIngestionJson,
  ingestionUuidSchema,
  screeningQuotaIdSchema,
} from '@job-scout/core';
import { assertLocalEmulatorTarget } from '../emulator.ts';
import type {
  ScreeningRepository,
  ScreeningRepositoryControls,
  ScreeningTarget,
} from './contracts.ts';
import { createCommandOperations } from './repository-command.ts';
import { createDispatchOperations } from './repository-dispatch.ts';
import { createScreeningRecords } from './repository-records.ts';
import { createReservationOperations } from './repository-reservation.ts';
import { createSettlementOperations } from './repository-settlement.ts';
import { createScreeningStorage } from './repository-storage.ts';
import { createWorkOperations } from './repository-work.ts';
import { createRankingOperations } from './ranking-repository.ts';

export type * from './contracts.ts';
export type { RankingRequestWitness } from '@job-scout/core';

export function screeningStoreIds(target: ScreeningTarget) {
  const { config, role, datasetId } = target;
  const { baseUrl, projectId } = assertLocalEmulatorTarget(config);
  const targets = {
    evaluation: ['demo-job-scout-eval', 'http://127.0.0.1:8082'],
    fixtures: ['demo-job-scout-test', 'http://127.0.0.1:8080'],
    owner_first_test: ['demo-job-scout-first-test', 'http://127.0.0.1:8083'],
  };
  const validTarget =
    targets[role][0] === projectId && targets[role][1] === baseUrl.origin;
  const { processId, volumeId, hubUrl, continuity } = target.store;
  const hub = new URL(hubUrl);
  const validMode =
    config.providerMode === 'offline' ||
    (role === 'evaluation' &&
      config.environment === 'local' &&
      config.providerMode === 'live_integration' &&
      config.aiBudget !== null);
  if (
    !validTarget ||
    !validMode ||
    !ingestionUuidSchema.safeParse(datasetId).success ||
    !screeningQuotaIdSchema.safeParse(processId).success ||
    !screeningQuotaIdSchema.safeParse(volumeId).success ||
    hub.protocol !== 'http:' ||
    hub.hostname !== '127.0.0.1' ||
    hub.href !== hub.origin + '/' ||
    !['current', 'reset', 'restored'].includes(continuity) ||
    (role === 'owner_first_test' &&
      (hub.origin !== 'http://127.0.0.1:4403' || !target.committedJobicyStatus))
  ) {
    throw new Error('Invalid screening repository target');
  }
  const snapshot = hashIngestionJson([
    role,
    projectId,
    datasetId,
    processId,
    volumeId,
    hub.origin,
  ]);
  const namespace = hashIngestionJson([
    'screening-v1',
    role,
    projectId,
    datasetId,
  ]);
  return { namespace, snapshot };
}

export function createScreeningRepository(
  target: ScreeningTarget,
  controls: ScreeningRepositoryControls,
): ScreeningRepository {
  const { config } = target;
  const { namespace, snapshot } = screeningStoreIds(target);
  const storage = createScreeningStorage(target, controls, namespace, snapshot);
  const records = createScreeningRecords(storage);
  const ranking = createRankingOperations(
    storage,
    config.providerMode === 'offline',
  );
  const { settleAttempt, abandon } = createSettlementOperations(
    storage,
    records,
    ranking,
  );
  return {
    ...createCommandOperations(storage, abandon),
    ...createWorkOperations(storage, records, ranking),
    ...createReservationOperations(storage, records, config, ranking),
    ...createDispatchOperations(storage, records, ranking),
    settleAttempt,
    dispose: async () => {
      await storage.operations.dispose();
    },
  };
}
