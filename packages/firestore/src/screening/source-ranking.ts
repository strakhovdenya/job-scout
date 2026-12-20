import { FieldPath } from '@google-cloud/firestore';
import {
  fixtureSourceAuthoritySchema,
  fixtureSourceAuthorityRecordSchema,
  decisionsProofSchema,
  matchesRankingDecisionsVacancy,
  permitsSourceRanking,
  rankingDecisionsVersion,
  verifyProjection,
  screeningRequestDigestSchema,
  sourceRankingLimit,
  sourceRankingMember,
  sourceRankingRetention,
  type IngestedVacancy,
  type RankingDecisionsRequest,
  type SourceHealth,
} from '@job-scout/core';
import {
  publicHealth,
  exactFields,
  readControl,
  readSource,
} from '../ingestion/documents.ts';
import { readVacancy } from '../ingestion/vacancy-write.ts';
import { screeningStoreIds } from './repository.ts';
import { documentValue } from './transactions.ts';
import { createScreeningStorage, same } from './repository-storage.ts';
import { createRankingOperations } from './ranking-repository.ts';
import { sourceRankingRecords } from './source-ranking-records.ts';
import {
  cleanSourceDerivatives,
  type SourceCleanupInput,
  type SourceCleanupResult,
} from './source-ranking-cleanup.ts';
import type { OperationCost } from '../ingestion/contracts.ts';
import type {
  DecisionsCaseReadback,
  FixtureSourceAuthority,
  ScreeningRepositoryControls,
  ScreeningTarget,
  SourceRankingMember,
} from './contracts.ts';
export type {
  FixtureSourceAuthority,
  SourceRankingMember,
} from './contracts.ts';

export interface SourceRankingCandidate {
  readonly vacancy: IngestedVacancy;
  readonly health: SourceHealth;
  readonly authority: FixtureSourceAuthority | null;
}

export interface SourceRankingSlice {
  readonly candidates: readonly SourceRankingCandidate[];
  readonly continuation: string | null;
  readonly omitted?: boolean;
}

export interface SourceRankingAccess {
  readonly deadlineMs: number;
  readonly remaining: OperationCost;
}

export interface SourceRankingReadback {
  readonly applicability: SourceRankingMember;
  readonly generating: DecisionsCaseReadback;
  readonly request: RankingDecisionsRequest;
}

export interface SourceRankingRepository {
  listCandidates(
    input: SourceRankingAccess & {
      readonly limit: number;
      readonly continuation: string | null;
    },
  ): Promise<SourceRankingSlice>;
  recordFixtureAuthority(authority: FixtureSourceAuthority): Promise<void>;
  readCurrentAuthority(
    input: SourceRankingAccess & { readonly member: SourceRankingMember },
  ): Promise<boolean>;
  readCurrentRank(
    input: SourceRankingAccess & { readonly member: SourceRankingMember },
  ): Promise<SourceRankingReadback | null>;
  cleanDerivatives(input: SourceCleanupInput): Promise<SourceCleanupResult>;
}

export type PrivateReportSourceView =
  | {
      readonly kind: 'complete';
      readonly generation: string;
      readonly candidates: readonly SourceRankingCandidate[];
    }
  | { readonly kind: 'incomplete' | 'unverified' };

export interface PrivateReportSourceReader {
  readPrivateReportView(
    input: SourceRankingAccess & { readonly limit: number },
  ): Promise<PrivateReportSourceView>;
}

export function createSourceRankingRepository(
  target: ScreeningTarget,
  controls: ScreeningRepositoryControls,
): SourceRankingRepository & PrivateReportSourceReader {
  if (
    target.role !== 'fixtures' ||
    target.config.providerMode !== 'offline' ||
    target.store.continuity !== 'current'
  ) {
    throw new Error('Source ranking requires a current offline fixture store');
  }
  const { namespace, snapshot } = screeningStoreIds(target);
  const storage = createScreeningStorage(target, controls, namespace, snapshot);
  const db = storage.documents.ownerRef.firestore;
  const ranking = createRankingOperations(storage, true);
  const { datasetId } = target;
  const records = sourceRankingRecords(db, namespace, datasetId);
  const { ingestion, authorityRef } = records;
  return {
    readPrivateReportView(_input) {
      throw new Error(
        'Issue #49 RED: verified private report source read is missing',
      );
    },
    async listCandidates(input) {
      const { continuation, remaining } = input;
      const limit = Math.min(
        input.limit,
        sourceRankingLimit,
        Math.floor((remaining.reads - 3) / 2),
      );
      const open = () =>
        !controls.signal.aborted && controls.now() < input.deadlineMs;
      if (
        !Number.isSafeInteger(limit) ||
        limit < 1 ||
        !open() ||
        (continuation !== null &&
          !screeningRequestDigestSchema.safeParse(continuation).success)
      ) {
        return { candidates: [], continuation, omitted: true };
      }
      const query = ingestion.vacancies
        .where('source', '==', 'jobicy')
        .orderBy(FieldPath.documentId());
      const slice = await storage.operations.bounded(input.deadlineMs, () =>
        db.runTransaction(
          async (tx) => {
            const control = readControl(await tx.get(ingestion.control));
            const source = readSource(
              await tx.get(ingestion.source('jobicy')),
              'jobicy',
            );
            if (
              control?.datasetId !== datasetId ||
              control.cleanup.kind !== 'clear' ||
              !source
            ) {
              return { candidates: [], continuation: null };
            }
            if (control.retainedCounts.jobicy > sourceRankingLimit) {
              return { candidates: [], continuation: null, omitted: true };
            }
            const page = await tx.get(
              (continuation ? query.startAfter(continuation) : query).limit(
                limit + 1,
              ),
            );
            const candidates: SourceRankingCandidate[] = [];
            const health = publicHealth(source);
            for (const doc of page.docs.slice(0, limit)) {
              if (!open()) {
                return {
                  candidates,
                  continuation:
                    candidates.at(-1)?.vacancy.identity.recordId ??
                    continuation,
                };
              }
              const vacancy = readVacancy(doc);
              if (vacancy) {
                const authority = await records.readEvidence(
                  tx,
                  doc.id,
                  source.lastPolicyFingerprint,
                );
                candidates.push({ vacancy, health, authority });
              }
            }
            return {
              candidates,
              continuation:
                page.size > limit
                  ? (page.docs[limit - 1]?.id ?? continuation)
                  : null,
            };
          },
          { maxAttempts: 1 },
        ),
      );
      return slice;
    },
    async recordFixtureAuthority(value) {
      const authority = fixtureSourceAuthoritySchema.parse(value);
      const utc = storage.utcNow();
      const checkedAt = Date.parse(authority.providerCheckedAt);
      if (
        checkedAt > Date.parse(authority.receivedAt) ||
        Date.parse(authority.receivedAt) > utc
      ) {
        throw new Error('Fixture authority has an invalid timestamp');
      }
      const id = authority.member.identity.recordId;
      const ref = authorityRef(id);
      await db.runTransaction(
        async (tx) => {
          const control = readControl(await tx.get(ingestion.control));
          const vacancy = readVacancy(
            await tx.get(ingestion.vacancies.doc(id)),
          );
          const source = readSource(
            await tx.get(ingestion.source('jobicy')),
            'jobicy',
          );
          const previous = documentValue(
            await tx.get(ref),
            fixtureSourceAuthorityRecordSchema,
          );
          if (
            !vacancy ||
            !source ||
            control?.datasetId !== datasetId ||
            control.cleanup.kind !== 'clear' ||
            !same(sourceRankingMember(datasetId, vacancy), authority.member) ||
            (utc >= sourceRankingRetention(vacancy) &&
              authority.state === 'active')
          ) {
            throw new Error(
              'Fixture authority requires a retained source member',
            );
          }
          if (
            previous?.evidence.state === 'purged' ||
            previous?.evidence.state === 'withdrawn'
          ) {
            return;
          }
          if (previous) {
            const priorTime = Date.parse(previous.evidence.providerCheckedAt);
            if (checkedAt < priorTime) {
              return;
            }
            if (checkedAt === priorTime) {
              if (
                !same(previous.evidence.member, authority.member) ||
                previous.evidence.state !== authority.state
              ) {
                tx.set(ref, {
                  ...previous,
                  evidence: { ...previous.evidence, state: 'pending' },
                });
              }
              return;
            }
          }
          tx.set(ref, {
            evidence: authority,
            policyFingerprint: source.lastPolicyFingerprint,
          });
        },
        { maxAttempts: 2 },
      );
    },
    async readCurrentRank(input) {
      if (
        input.remaining.reads < 11 ||
        controls.signal.aborted ||
        controls.now() >= input.deadlineMs
      ) {
        return null;
      }
      try {
        return await storage.operations.readSnapshot(async (tx) => {
          const current = await records.current(
            tx,
            input.member,
            controls.utcNow(),
          );
          if (!current) {
            return null;
          }
          const root = await records.inventory(
            tx,
            input.member.identity.recordId,
          );
          if (
            !root ||
            root.erasing ||
            !root.current.acceptedProof ||
            controls.utcNow() >= root.expiresAt ||
            !same(root.current.applicability, input.member)
          ) {
            return null;
          }
          const generating = await ranking.readResult(
            tx,
            root.current.workKey,
            rankingDecisionsVersion,
          );
          if (
            generating?.schemaVersion !== rankingDecisionsVersion ||
            !generating.accepted ||
            !matchesRankingDecisionsVacancy(
              current.vacancy.content,
              generating.rankingInputText,
              generating.spanMap,
            )
          ) {
            return null;
          }
          const witness = verifyProjection(
            generating.identity,
            generating.rankingInputText,
            generating.spanMap,
          );
          const proofRow = exactFields(
            (
              await tx.get(
                db
                  .collection('screeningOperations')
                  .doc(root.current.acceptedProof),
              )
            ).data(),
            ['digest', 'value'],
          );
          const operation = decisionsProofSchema.safeParse(proofRow.value);
          const acceptedAttempt = generating.attempts.find(
            ({ ordinal }) =>
              generating.participations[ordinal - 1]?.disposition ===
              'accepted',
          );
          if (
            !witness ||
            !screeningRequestDigestSchema.safeParse(proofRow.digest).success ||
            !operation.success ||
            operation.data.transition !== 'settled' ||
            operation.data.attemptId !== acceptedAttempt?.id ||
            controls.now() >= input.deadlineMs ||
            !permitsSourceRanking(
              datasetId,
              current.vacancy,
              current.health,
              current.authority,
              controls.utcNow(),
            )
          ) {
            return null;
          }
          return {
            applicability: root.current.applicability,
            generating,
            request: witness.request,
          };
        });
      } catch {
        return null;
      }
    },
    async readCurrentAuthority(input) {
      if (
        input.remaining.reads < 5 ||
        controls.signal.aborted ||
        controls.now() >= input.deadlineMs
      ) {
        return false;
      }
      try {
        return await storage.operations.readSnapshot(async (tx) => {
          const current = await records.current(
            tx,
            input.member,
            controls.utcNow(),
          );
          if (!current) {
            return false;
          }
          const root = await records.inventory(
            tx,
            input.member.identity.recordId,
          );
          const utc = controls.utcNow();
          return (
            controls.now() < input.deadlineMs &&
            (!root || (!root.erasing && utc < root.expiresAt)) &&
            permitsSourceRanking(
              datasetId,
              current.vacancy,
              current.health,
              current.authority,
              utc,
            )
          );
        });
      } catch {
        return false;
      }
    },
    cleanDerivatives(input) {
      return cleanSourceDerivatives(input, storage, records);
    },
  };
}
