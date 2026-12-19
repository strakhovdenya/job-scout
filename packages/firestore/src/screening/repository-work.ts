import {
  rankingDecisionsVersion,
  screeningWorkIdentitySchema as identitySchema,
  screeningRequestDigestSchema,
} from '@job-scout/core';
import type {
  ScreeningAttemptIdentityV3,
  ScreeningAttemptV3,
  ScreeningMutation,
  ScreeningProofV3,
  ScreeningReadCaseV3,
  ScreeningRegisterV3,
  ScreeningRepository,
  ScreeningWorkRow,
  ScreeningWorkRowV3,
} from './contracts.ts';
import {
  attemptDocumentV3Schema,
  groupV3Schema,
  proofV3Schema,
  publicWorkV3,
  storedWorkV3Schema,
  workIdentityV3Schema,
  type StoredAttemptV3,
} from './documents-v3.ts';
import {
  campaignSchema,
  commandSchema,
  workSchema,
  type Work,
} from './documents.ts';
import { documentValue, refuse } from './transactions.ts';
import type { RankingProof } from '@job-scout/core';
import type {
  RankingRead,
  RankingRegister,
  RankingCaseReadback,
  DecisionsCaseReadback,
  DecisionsRead,
  DecisionsRegister,
} from './contracts.ts';
import type { RankingOperations } from './ranking-repository.ts';
import type { DecisionsProof } from './ranking-decisions-records.ts';

import { groupEligibility } from './repository-eligibility.ts';
import { workView, type ScreeningRecords } from './repository-records.ts';
import {
  confirmedGroup,
  groupOptions,
  same,
  workDeadline,
  type ScreeningStorage,
} from './repository-storage.ts';

export function createWorkOperations(
  storage: ScreeningStorage,
  records: ScreeningRecords,
  ranking: RankingOperations,
) {
  const { operations, utcNow, documents, fence } = storage;
  const { commandRef, workKey, campaignRef, workRef, attemptRef } = documents;
  const { own } = fence;
  const {
    saveWork,
    saveWorkV3,
    readGroupRows,
    matchesParticipation,
    matchesGroup,
  } = records;

  function registerWork(
    input: DecisionsRegister,
  ): Promise<ScreeningMutation<DecisionsProof>>;
  function registerWork(
    input: RankingRegister,
  ): Promise<ScreeningMutation<RankingProof>>;
  function registerWork(
    input: ScreeningRegisterV3,
  ): Promise<ScreeningMutation<ScreeningProofV3>>;
  function registerWork(
    input: Parameters<ScreeningRepository['registerWork']>[0],
  ): Promise<ScreeningMutation<ScreeningWorkRow>>;
  async function registerWork(
    input:
      | Parameters<ScreeningRepository['registerWork']>[0]
      | ScreeningRegisterV3
      | RankingRegister
      | DecisionsRegister,
  ): Promise<
    ScreeningMutation<
      ScreeningWorkRow | ScreeningProofV3 | RankingProof | DecisionsProof
    >
  > {
    if (
      input.schemaVersion === 'ranking-v1' ||
      input.schemaVersion === rankingDecisionsVersion
    ) {
      return ranking.register(input);
    }
    if (input.schemaVersion === 3) {
      return registerGroupMember(input);
    }
    const { identity, lease } = input;
    if (!identitySchema.safeParse(identity).success) {
      return { kind: 'refused', reason: 'invalid_work' } as const;
    }
    const result = await operations.mutate(
      'register',
      input.operationId,
      input,
      workSchema,
      async (tx) => {
        await own(tx, lease, utcNow());
        const campaign = campaignRef(identity.campaignId);
        const existing = documentValue(await tx.get(campaign), campaignSchema);
        const row = documentValue(
          await tx.get(workRef(workKey(identity))),
          workSchema,
        );
        if (
          (existing && existing.digest !== identity.campaignDigest) ||
          (row && !same(row.identity, identity))
        ) {
          refuse('work_identity_mismatch');
        }
        if (!existing) {
          tx.put(campaign, { digest: identity.campaignDigest });
        }
        if (row) {
          return row;
        }
        const initialized: Work = {
          identity,
          attempts: [],
          accepted: null,
          nextEligibleAtMs: null,
        };
        saveWork(tx, initialized);
        return initialized;
      },
      { deadline: workDeadline(lease) },
    );
    if (result.kind === 'confirmed') {
      return { ...result, value: workView(result.value) };
    }
    return result;
  }

  function readCase(identity: RankingRead): Promise<RankingCaseReadback | null>;
  function readCase(
    identity: DecisionsRead,
  ): Promise<DecisionsCaseReadback | null>;
  function readCase(
    identity: ScreeningReadCaseV3,
  ): Promise<ScreeningWorkRowV3 | null>;
  function readCase(
    identity: Parameters<ScreeningRepository['readCase']>[0],
  ): Promise<ScreeningWorkRow | null>;
  async function readCase(
    identity:
      | Parameters<ScreeningRepository['readCase']>[0]
      | ScreeningReadCaseV3
      | RankingRead
      | DecisionsRead,
  ): Promise<
    | ScreeningWorkRow
    | ScreeningWorkRowV3
    | RankingCaseReadback
    | DecisionsCaseReadback
    | null
  > {
    if (
      identity.schemaVersion === 'ranking-v1' ||
      identity.schemaVersion === rankingDecisionsVersion
    ) {
      return ranking.readCase(identity);
    }
    if (identity.schemaVersion === 3) {
      return readGroupMember(identity);
    }
    try {
      const row = documentValue(
        await operations.read(workRef(workKey(identity))),
        workSchema,
      );
      if (
        row?.identity.campaignId === identity.campaignId &&
        row.identity.caseId === identity.caseId
      ) {
        return workView(row);
      }
    } catch {
      // Unreadable state does not establish a result.
    }
    return null;
  }

  async function registerGroupMember(input: ScreeningRegisterV3) {
    const { identity, lease } = input;
    if (!workIdentityV3Schema.safeParse(identity).success) {
      return { kind: 'refused', reason: 'invalid_work' } as const;
    }
    const key = workKey(identity);
    const result = await operations.mutate(
      'register-v3',
      input.operationId,
      input,
      proofV3Schema,
      async (tx) => {
        await own(tx, lease, utcNow());
        const campaign = campaignRef(identity.campaignId);
        const existing = documentValue(await tx.get(campaign), campaignSchema);
        const row = await tx.get(workRef(key));
        const registration = workIdentityV3Schema.safeParse(
          row.get('identity'),
        );
        if (
          (existing && existing.digest !== identity.campaignDigest) ||
          (row.exists &&
            (!registration.success || !same(registration.data, identity)))
        ) {
          refuse('work_identity_mismatch');
        }
        if (!existing) {
          tx.put(campaign, { digest: identity.campaignDigest });
        }
        if (!row.exists) {
          saveWorkV3(tx, {
            schemaVersion: 3,
            identity,
            accepted: null,
            participations: [],
            nextEligibleAtMs: null,
          });
        }
        return {
          transition: 'registered',
          workKey: key,
        } satisfies ScreeningProofV3;
      },
      groupOptions(lease),
    );
    return confirmedGroup(result);
  }

  async function readGroupMember(
    identity: ScreeningReadCaseV3,
  ): Promise<ScreeningWorkRowV3 | null> {
    try {
      const row = documentValue(
        await operations.read(workRef(workKey(identity))),
        storedWorkV3Schema,
      );
      if (
        row?.identity.campaignId !== identity.campaignId ||
        row.identity.caseId !== identity.caseId
      ) {
        return null;
      }
      let latest: StoredAttemptV3 | null = null;
      for (const { attemptId, ordinal } of row.participations) {
        const attempt = documentValue(
          await operations.read(attemptRef(attemptId)),
          attemptDocumentV3Schema,
        );
        if (!attempt || !matchesParticipation(attempt, row, ordinal)) {
          return null;
        }
        latest = attempt;
      }
      const view = publicWorkV3(row);
      if (identity.forLogicalCommand === undefined) {
        return view;
      }
      const campaign = documentValue(
        await operations.read(campaignRef(row.identity.campaignId)),
        campaignSchema,
      );
      if (campaign?.digest !== row.identity.campaignDigest) {
        return null;
      }
      const commandEligibleAtMs = await groupEligibility(
        row,
        identity.forLogicalCommand,
        matchesParticipation,
        async (id) =>
          documentValue(await operations.read(commandRef(id)), commandSchema),
        (id) => Promise.resolve(latest?.id === id ? latest : null),
      );
      return { ...view, commandEligibleAtMs };
    } catch {
      return null;
    }
  }

  async function readAttempt(
    identity: ScreeningAttemptIdentityV3,
  ): Promise<ScreeningAttemptV3 | null> {
    if (
      !groupV3Schema.safeParse(identity.group).success ||
      !screeningRequestDigestSchema.safeParse(identity.attemptId).success
    ) {
      return null;
    }
    try {
      const tx = { get: operations.read };
      const attempt = documentValue(
        await tx.get(attemptRef(identity.attemptId)),
        attemptDocumentV3Schema,
      );
      if (!attempt || !matchesGroup(attempt, identity, true)) {
        return null;
      }
      if (attempt.state !== 'abandoned') {
        await readGroupRows(tx, attempt);
      }
      const state = attempt.state;
      return {
        identity: {
          ...identity,
          group: { ...identity.group, ...attempt.request },
        },
        state,
        logicalCommandId: attempt.logicalCommandId,
        charge: attempt.charge,
        ...(attempt.receipt ? { receipt: attempt.receipt } : {}),
        ...(attempt.metering ? { metering: attempt.metering } : {}),
      };
    } catch {
      return null;
    }
  }

  return { registerWork, readCase, readAttempt };
}
