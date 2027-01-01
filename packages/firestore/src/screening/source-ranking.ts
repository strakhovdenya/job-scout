import { FieldPath, type Firestore } from '@google-cloud/firestore';
import {
  fixtureSourceAuthoritySchema,
  fixtureSourceAuthorityRecordSchema,
  hashIngestionJson,
  decisionsProofSchema,
  matchesRankingDecisionsVacancy,
  permitsSourceRanking,
  rankingDecisionsVersion,
  verifyProjection,
  screeningRequestDigestSchema,
  sourceRankingLimit,
  sourceRankingMember,
  sourceInventorySchema,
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
  type StoredSource,
} from '../ingestion/documents.ts';
import { readVacancy } from '../ingestion/vacancy-write.ts';
import { screeningStoreIds } from './repository.ts';
import { documentValue } from './transactions.ts';
import { createScreeningStorage, same } from './repository-storage.ts';
import { createRankingOperations } from './ranking-repository.ts';
import { createDirectRankStore } from './direct-rank-store.ts';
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
      readonly candidates: readonly (SourceRankingCandidate & {
        readonly display: 'permitted' | 'held' | 'unavailable';
        readonly hadAcceptedRank: boolean;
      })[];
    }
  | { readonly kind: 'incomplete' | 'unverified' };

export interface PrivateReportSourceReader {
  readPrivateReportView(
    input: SourceRankingAccess & {
      readonly limit: number;
      readonly purpose?: 'admission' | 'reconciliation';
    },
  ): Promise<PrivateReportSourceView>;
}

export function createSourceRankingRepository(
  target: ScreeningTarget,
  controls: ScreeningRepositoryControls,
  database?: Firestore,
): SourceRankingRepository & PrivateReportSourceReader {
  if (
    (target.role !== 'fixtures' && target.role !== 'owner_first_test') ||
    target.config.providerMode !== 'offline' ||
    target.store.continuity !== 'current'
  ) {
    throw new Error('Source ranking requires a current offline fixture store');
  }
  const { namespace, snapshot } = screeningStoreIds(target);
  const storage = createScreeningStorage(
    target,
    controls,
    namespace,
    snapshot,
    database,
  );
  const db = storage.documents.ownerRef.firestore;
  const ranking = createRankingOperations(storage, true);
  const directStore = createDirectRankStore(db, namespace);
  const { datasetId } = target;
  const records = sourceRankingRecords(
    db,
    namespace,
    datasetId,
    target.committedJobicyStatus,
  );
  const { ingestion, authorityRef } = records;
  const retainedVacancies = ingestion.vacancies.orderBy(FieldPath.documentId());
  return {
    async readPrivateReportView(input): Promise<PrivateReportSourceView> {
      const { limit, remaining, deadlineMs, purpose } = input;
      const admission = purpose === 'admission';
      const reconciliation = purpose === 'reconciliation';
      const open = () =>
        !controls.signal.aborted && controls.now() < deadlineMs;
      if (
        !open() ||
        !Number.isSafeInteger(limit) ||
        limit < 1 ||
        limit > sourceRankingLimit ||
        !Number.isSafeInteger(remaining.reads) ||
        remaining.reads < 3 + 3 * limit
      ) {
        return { kind: 'incomplete' };
      }
      try {
        return await storage.operations.bounded(deadlineMs, () =>
          db.runTransaction(
            async (tx): Promise<PrivateReportSourceView> => {
              const control = readControl(await tx.get(ingestion.control));
              const [jobicySnap, himalayasSnap] = await tx.getAll(
                ingestion.source('jobicy'),
                ingestion.source('himalayas'),
              );
              const jobicySource = jobicySnap
                ? readSource(jobicySnap, 'jobicy')
                : null;
              const himalayasSource = himalayasSnap
                ? readSource(himalayasSnap, 'himalayas')
                : null;
              const sourcesByKey: Record<
                'jobicy' | 'himalayas' | 'greenhouse' | 'ashby' | 'lever',
                StoredSource | null
              > = {
                jobicy: jobicySource,
                himalayas: himalayasSource,
                greenhouse: null,
                ashby: null,
                lever: null,
              };
              const anySource = jobicySource ?? himalayasSource;
              if (
                !admission &&
                (control?.cleanup.kind !== 'clear' ||
                  (target.committedJobicyStatus &&
                    (jobicySource?.statusApplication.recoveryRequired ||
                      jobicySource?.statusApplication.batch !== null)))
              ) {
                return { kind: 'unverified' };
              }
              if (control && control.datasetId !== datasetId) {
                return { kind: 'unverified' };
              }
              const retainedJobicyCount = control?.retainedCounts.jobicy ?? 0;
              const retainedHimalayasCount =
                control?.retainedCounts.himalayas ?? 0;
              const retainedCount =
                retainedJobicyCount + retainedHimalayasCount;
              if (
                (jobicySource?.retainedCount ?? 0) !== retainedJobicyCount ||
                (himalayasSource?.retainedCount ?? 0) !==
                  retainedHimalayasCount ||
                (!control && anySource)
              ) {
                return { kind: 'unverified' };
              }
              if (retainedCount > limit || !open()) {
                return { kind: 'incomplete' };
              }
              const page = await tx.get(retainedVacancies.limit(limit + 1));
              if (page.size > limit) {
                return { kind: 'incomplete' };
              }
              if (page.size !== retainedCount) {
                return { kind: 'unverified' };
              }
              if (admission && !anySource) {
                return {
                  kind: 'complete',
                  generation: snapshot,
                  candidates: [],
                };
              }
              if (!anySource) {
                return { kind: 'unverified' };
              }
              if (reconciliation) {
                const policy = target.committedJobicyStatus;
                if (
                  !policy ||
                  !jobicySource ||
                  controls.utcNow() >= policy.validUntilMs ||
                  jobicySource.lastPolicyFingerprint !==
                    policy.policyFingerprint ||
                  jobicySource.blockedReason !== null ||
                  jobicySource.suspensionReason !== null ||
                  jobicySource.retryReceiptUncertain !== null
                ) {
                  return { kind: 'unverified' };
                }
                // Cleanup can outlive its vacancy, so include orphaned inventory.
                const prefix = namespace + '-';
                const inventory = await tx.get(
                  db
                    .collection('screeningSourceInventory')
                    .orderBy(FieldPath.documentId())
                    .startAt(prefix)
                    .endBefore(prefix + 'g')
                    .limit(limit + 1),
                );
                if (
                  !open() ||
                  inventory.size > limit ||
                  inventory.docs.some(
                    (doc) => documentValue(doc, sourceInventorySchema)?.erasing,
                  )
                ) {
                  return { kind: 'unverified' };
                }
                return {
                  kind: 'complete',
                  generation: snapshot,
                  candidates: [],
                };
              }
              const healthByKey: Record<
                'jobicy' | 'himalayas' | 'greenhouse' | 'ashby' | 'lever',
                SourceHealth | null
              > = {
                jobicy: jobicySource ? publicHealth(jobicySource) : null,
                himalayas: himalayasSource
                  ? publicHealth(himalayasSource)
                  : null,
                greenhouse: null,
                ashby: null,
                lever: null,
              };
              const evidence = [];
              const inventoryDocs =
                admission || page.empty
                  ? []
                  : await tx.getAll(
                      ...page.docs.map(({ id }) => records.inventoryRef(id)),
                    );
              for (const [index, doc] of page.docs.entries()) {
                if (!open()) {
                  return { kind: 'incomplete' };
                }
                const vacancy = readVacancy(doc);
                if (vacancy?.identity.recordId !== doc.id) {
                  return { kind: 'unverified' };
                }
                const itemSource = sourcesByKey[vacancy.identity.source];
                const itemHealth = healthByKey[vacancy.identity.source];
                if (!itemSource || !itemHealth) {
                  return { kind: 'unverified' };
                }
                if (admission) {
                  // Sizing reserves space for retained rows that status may confirm.
                  evidence.push({
                    vacancy,
                    health: itemHealth,
                    authority: null,
                    rankInventory: null,
                    hadAcceptedRank: false,
                  });
                  continue;
                }
                const authority = await records.readEvidence(
                  tx,
                  vacancy,
                  itemSource.lastPolicyFingerprint,
                  controls.utcNow(),
                );
                const inventoryDoc = inventoryDocs[index];
                if (
                  inventoryDoc?.ref.path !== records.inventoryRef(doc.id).path
                ) {
                  return { kind: 'unverified' };
                }
                const inventory = documentValue(
                  inventoryDoc,
                  sourceInventorySchema,
                );
                if (inventory?.erasing) {
                  return { kind: 'unverified' };
                }
                evidence.push({
                  vacancy,
                  health: itemHealth,
                  authority,
                  rankInventory:
                    inventory === null ? null : hashIngestionJson(inventory),
                  hadAcceptedRank: Boolean(
                    inventory?.current.acceptedProof ??
                    inventory?.predecessor?.acceptedProof,
                  ),
                });
              }
              if (!open()) {
                return { kind: 'incomplete' };
              }
              const utc = controls.utcNow();
              const candidates = evidence.map((candidate) => {
                const { vacancy, authority, health } = candidate;
                const state = authority?.state;
                let display: 'permitted' | 'held' | 'unavailable' = 'held';
                if (admission && utc < sourceRankingRetention(vacancy)) {
                  display = 'permitted';
                } else if (
                  permitsSourceRanking(
                    datasetId,
                    vacancy,
                    health,
                    authority,
                    utc,
                  )
                ) {
                  display = 'permitted';
                } else if (
                  utc >= sourceRankingRetention(vacancy) ||
                  state === 'unavailable' ||
                  state === 'withdrawn' ||
                  state === 'purged'
                ) {
                  display = 'unavailable';
                }
                return { ...candidate, display };
              });
              return {
                kind: 'complete',
                generation: admission
                  ? snapshot
                  : hashIngestionJson([
                      namespace,
                      snapshot,
                      datasetId,
                      jobicySource?.lastPolicyFingerprint ?? null,
                      himalayasSource?.lastPolicyFingerprint ?? null,
                      healthByKey.jobicy,
                      healthByKey.himalayas,
                      candidates.map((candidate) =>
                        hashIngestionJson(candidate),
                      ),
                    ]),
                candidates: candidates.map(
                  ({ rankInventory: _rankInventory, ...candidate }) =>
                    candidate,
                ),
              };
            },
            { maxAttempts: 1 },
          ),
        );
      } catch {
        return { kind: 'unverified' };
      }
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
      const query = retainedVacancies;
      const slice = await storage.operations.bounded(input.deadlineMs, () =>
        db.runTransaction(
          async (tx) => {
            const control = readControl(await tx.get(ingestion.control));
            const [jobicySnap, himalayasSnap] = await tx.getAll(
              ingestion.source('jobicy'),
              ingestion.source('himalayas'),
            );
            const sourcesByKey: Record<
              'jobicy' | 'himalayas' | 'greenhouse' | 'ashby' | 'lever',
              StoredSource | null
            > = {
              jobicy: jobicySnap ? readSource(jobicySnap, 'jobicy') : null,
              himalayas: himalayasSnap
                ? readSource(himalayasSnap, 'himalayas')
                : null,
              greenhouse: null,
              ashby: null,
              lever: null,
            };
            const anySource = sourcesByKey.jobicy ?? sourcesByKey.himalayas;
            if (
              control?.datasetId !== datasetId ||
              control.cleanup.kind !== 'clear' ||
              !anySource
            ) {
              return { candidates: [], continuation: null };
            }
            if (
              control.retainedCounts.jobicy + control.retainedCounts.himalayas >
              sourceRankingLimit
            ) {
              return { candidates: [], continuation: null, omitted: true };
            }
            const page = await tx.get(
              (continuation ? query.startAfter(continuation) : query).limit(
                limit + 1,
              ),
            );
            const candidates: SourceRankingCandidate[] = [];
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
                const source = sourcesByKey[vacancy.identity.source];
                if (!source) {
                  continue;
                }
                const authority = await records.readEvidence(
                  tx,
                  vacancy,
                  source.lastPolicyFingerprint,
                  controls.utcNow(),
                );
                candidates.push({
                  vacancy,
                  health: publicHealth(source),
                  authority,
                });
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
      if (target.committedJobicyStatus) {
        throw new Error('Committed Jobicy status is required');
      }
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
          const sourceKey = authority.member.identity.source;
          const source = readSource(
            await tx.get(ingestion.source(sourceKey)),
            sourceKey,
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
        const direct = await directStore.readRank({
          datasetId,
          recordId: input.member.identity.recordId,
        });
        if (direct && same(direct.applicability, input.member)) {
          return {
            applicability: direct.applicability,
            generating: {
              schemaVersion: rankingDecisionsVersion,
              identity: direct.identity,
              rankingInputText: direct.rankingInputText,
              spanMap: direct.spanMap,
              participations: [],
              attempts: [],
              accepted: direct.accepted,
              nextEligibleAtMs: null,
              eligibleAtMs: null,
            },
            request: direct.request,
          };
        }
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
