import type {
  DecisionsAttemptRef,
  DecisionsAuthorize,
  DecisionsBinding,
  DecisionsCaseReadback,
  DecisionsConfirm,
  DecisionsRead,
  DecisionsRegister,
  DecisionsReserve,
  DecisionsSettle,
  RankingCaseReadback,
  RankingAttemptRef,
  RankingAuthorize,
  RankingBinding,
  RankingConfirm,
  RankingRead,
  RankingRegister,
  RankingReserve,
  RankingSettle,
  ScreeningLease,
} from './contracts.ts';
import {
  emptyScreeningCharge,
  hashIngestionJson,
  rankingDecisionsAnalysisIdentitySchema,
  rankingDecisionsMeterBindingSchema,
  rankingDecisionsObservationSchema,
  rankingDecisionsReceiptSchema,
  rankingDecisionsRequestSchema,
  rankingDecisionsSpanMapSchema,
  rankingDecisionsVersion,
  type RankingDecisionsIdentity,
  type RankingDecisionsResult,
  rankingVersion,
  screeningBoundSchema,
  screeningHash,
  screeningLimits,
  screeningQuotaIdSchema,
  screeningQuotaTimeSchema,
  sourceRankingCampaign,
  sourceRankingCompatibility,
  type FixtureSourceAuthority,
  type RankingReceipt,
} from '@job-scout/core';
import {
  commandChargeAfter,
  meterFingerprint,
  reconcileQuota,
  reserveQuota,
  trustworthyCredit,
  windowCutoff,
} from './allowance.ts';
import {
  commandSchema,
  findClaim,
  ownerClaims,
  ownerSchema,
  quotaSchema,
  withClaim,
  withoutClaim,
  type Command,
  type Owner,
  type Quota,
} from './documents.ts';
import { witnessBytesV3 } from './documents-v3.ts';
import {
  rankingRecordAccess,
  rankingParticipantSchema,
  rankingProofSchema,
  rankingReceiptSchema,
  rankingRequestSchema,
  rankingSettlementObservationSchema,
  rankingWorkSchema,
  validRankingInput,
  verifyRankingHeadroom,
  type RankingAttempt,
  type RankingProof,
  type RankingWorkRow,
} from './ranking-records.ts';
import {
  decisionsAttemptMatches,
  decisionsObservationDigest,
  decisionsAttemptSchema,
  decisionsHeadroom,
  decisionsParticipantSchema,
  decisionsProofSchema,
  decisionsWorkSchema,
  matchesExcerpt,
  readSpans,
  storeSpans,
  verifyProjection,
  type DecisionsAttempt,
  type DecisionsProof,
  type DecisionsWorkRow,
} from './ranking-decisions-records.ts';
import { groupRetryScope, nextCommandMs } from './repository-eligibility.ts';
import {
  beforeProtectedCutoff,
  dispatchWindowEnd,
  reserveCommandDebit,
  finalDeadline,
  groupOptions,
  retryMs,
  same,
  workDeadline,
  type ScreeningStorage,
} from './repository-storage.ts';
import { reconcileScreeningMeter } from './settlement.ts';
import {
  sourceWorkKey,
  sourceRankingRecords,
  type SourceInvariantCache,
} from './source-ranking-records.ts';
import {
  documentValue,
  refuse,
  type ScreeningTransaction,
} from './transactions.ts';

type Work = RankingWorkRow | DecisionsWorkRow;
type Attempt = RankingAttempt | DecisionsAttempt;
type Receipt = RankingReceipt | NonNullable<DecisionsAttempt['receipt']>;
type Witness = RankingProof | DecisionsProof;
type Version = Witness['schemaVersion'];
const proofSchema = rankingProofSchema.or(decisionsProofSchema);
const reservationProofSchema = proofSchema.nullable();
const absent: RankingReceipt['metering'] = {
  kind: 'absent',
  exact: {},
  lowerBound: {},
  unrepresentable: [],
};
const lostReceipt = {
  delivery: 'possible',
  observedStart: false,
  completion: 'unproven',
  envelope: null,
  disposition: 'transport_failure',
  metering: absent,
  terminal: 'unproven',
} satisfies RankingReceipt;
const invalidBinding = {
  kind: 'refused',
  reason: 'invalid_ranking_binding',
} as const;

function proof(
  schemaVersion: Version,
  transition: RankingProof['transition'],
  fields: Omit<RankingProof, 'schemaVersion' | 'transition'>,
): Witness {
  return { schemaVersion, transition, ...fields };
}

function retryScope(receipt: Receipt) {
  const { disposition } = receipt;
  if (disposition === 'provider_rejection') {
    return null;
  }
  return groupRetryScope({ ...receipt, disposition, schemaVersion: 3 });
}

function eligibility(
  row: Work,
  logicalCommandId: string,
  last: Attempt | null,
  previous: Command | null,
) {
  if (
    row.accepted ||
    row.participations.length >= 4 ||
    row.participations.filter(
      (entry) => entry.logicalCommandId === logicalCommandId,
    ).length >= 2
  ) {
    return null;
  }
  const entry = row.participations.at(-1);
  if (!entry) {
    return 0;
  }
  if (
    !last?.receipt ||
    last.id !== entry.attemptId ||
    row.nextEligibleAtMs === null
  ) {
    return null;
  }
  const retry = retryScope(last.receipt);
  if (
    retry === null ||
    (last.receipt.status === 429 && last.receipt.retryAfterMs === undefined)
  ) {
    return null;
  }
  if (entry.logicalCommandId === logicalCommandId) {
    return retry === 'command' ? row.nextEligibleAtMs : null;
  }
  return previous
    ? (screeningQuotaTimeSchema.safeParse(
        Math.max(
          row.nextEligibleAtMs,
          (previous.lastClosedAt ?? previous.deadline) + nextCommandMs,
        ),
      ).data ?? null)
    : null;
}

export function createRankingOperations(
  storage: ScreeningStorage,
  enabled: boolean,
) {
  const {
    namespace,
    controls,
    operations,
    utcNow,
    getCommand,
    documents,
    fence,
    ledger,
  } = storage;
  const { ownerRef, workRef, quotaRef, commandRef } = documents;
  const { own, ownCached, invalidateOwner, currentOwner } = fence;
  let registerInvariantCache: {
    key: string;
    cache: SourceInvariantCache;
  } | null = null;
  function getRegisterCache(lease: ScreeningLease): SourceInvariantCache {
    const key = lease.token + ':' + String(lease.generation);
    if (registerInvariantCache?.key !== key) {
      registerInvariantCache = { key, cache: {} };
    }
    return registerInvariantCache.cache;
  }
  function clearRegisterCache() {
    registerInvariantCache = null;
  }
  let ownerTxTail: Promise<unknown> = Promise.resolve();
  function serializeOwnerTx<T>(action: () => Promise<T>): Promise<T> {
    const next = ownerTxTail.then(action, action);
    ownerTxTail = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }
  const { quota, readQuota } = ledger;
  const {
    keyOf: historicalKey,
    validIdentity: validHistorical,
    readWork: readHistoricalWork,
    readAttempt: readHistoricalAttempt,
    saveWork: saveHistoricalWork,
    saveAttempt: saveHistoricalAttempt,
    matchesRow: matchesHistorical,
  } = rankingRecordAccess(storage, enabled);

  const { attemptRef } = documents;
  const { datasetId } = storage.storeIdentity;
  const sources = sourceRankingRecords(
    ownerRef.firestore,
    namespace,
    datasetId,
    storage.storeIdentity.committedJobicyStatus,
  );
  function decisionsKey(identity: RankingDecisionsIdentity) {
    if (identity.campaignId === sourceRankingCampaign) {
      return sourceWorkKey(namespace, identity);
    }
    return hashIngestionJson([namespace, rankingDecisionsVersion, identity]);
  }

  function sourceBinding(
    identity: RankingDecisionsIdentity,
    authority: FixtureSourceAuthority | undefined,
  ) {
    if (identity.campaignId !== sourceRankingCampaign) {
      return authority === undefined;
    }
    return (
      authority !== undefined &&
      (storage.storeIdentity.role === 'fixtures' ||
        (storage.storeIdentity.role === 'owner_first_test' &&
          storage.storeIdentity.committedJobicyStatus !== undefined)) &&
      storage.storeIdentity.continuity === 'current'
    );
  }

  async function checkSource(
    tx: Reader,
    authority: FixtureSourceAuthority,
    key: string,
    utc: number,
  ) {
    await sources.requireCurrent(tx, authority, utc);
    const root = await sources.activeSlot(tx, authority, key);
    if (utc >= root.expiresAt) {
      refuse('source_retention_ended');
    }
    return root;
  }

  function validDecisions(identity: unknown) {
    const parsed = rankingDecisionsAnalysisIdentitySchema.safeParse(identity);
    return enabled && parsed.success && parsed.data.datasetId === datasetId;
  }

  function validBinding(input: RankingBinding | DecisionsBinding) {
    if (input.schemaVersion === rankingDecisionsVersion) {
      return (
        decisionsParticipantSchema.safeParse(input.participant).success &&
        validDecisions(input.participant.identity) &&
        sourceBinding(input.participant.identity, input.source) &&
        rankingDecisionsRequestSchema.safeParse(input.request).success
      );
    }
    return (
      rankingParticipantSchema.safeParse(input.participant).success &&
      validHistorical(input.participant.identity) &&
      rankingRequestSchema.safeParse(input.request).success &&
      input.participant.identity.descriptorSha256 ===
        input.request.descriptorSha256
    );
  }

  type Reader = Pick<ScreeningTransaction, 'get'>;
  async function readWork(
    tx: Reader,
    key: string,
    version: Version,
  ): Promise<Work> {
    if (version === rankingVersion) {
      return readHistoricalWork(tx, key);
    }
    const row = documentValue(await tx.get(workRef(key)), decisionsWorkSchema);
    if (
      !row ||
      !validDecisions(row.identity) ||
      decisionsKey(row.identity) !== key
    ) {
      refuse('work_unavailable');
    }
    return row;
  }
  async function readAttempt(
    tx: Reader,
    id: string,
    version: Version,
  ): Promise<Attempt> {
    if (version === rankingVersion) {
      return readHistoricalAttempt(tx, id);
    }
    const attempt = documentValue(
      await tx.get(attemptRef(id)),
      decisionsAttemptSchema,
    );
    if (attempt?.id !== id) {
      refuse('attempt_unavailable');
    }
    return attempt;
  }
  function saveWork(tx: ScreeningTransaction, key: string, row: Work) {
    if (row.schemaVersion === rankingVersion) {
      saveHistoricalWork(tx, key, row);
      return;
    }
    if (!decisionsWorkSchema.safeParse(row).success) {
      refuse('invalid_ranking_work');
    }
    tx.put(workRef(key), row);
  }
  function saveAttempt(tx: ScreeningTransaction, attempt: Attempt) {
    if (attempt.schemaVersion === rankingVersion) {
      saveHistoricalAttempt(tx, attempt);
      return;
    }
    if (!decisionsAttemptSchema.safeParse(attempt).success) {
      refuse('invalid_ranking_attempt');
    }
    tx.put(attemptRef(attempt.id), attempt);
  }
  function matchesRow(row: Work, attempt: Attempt) {
    if (
      row.schemaVersion === rankingVersion &&
      attempt.schemaVersion === rankingVersion
    ) {
      return matchesHistorical(row, attempt);
    }
    return (
      row.schemaVersion === rankingDecisionsVersion &&
      attempt.schemaVersion === rankingDecisionsVersion &&
      attempt.workKey === decisionsKey(row.identity) &&
      decisionsAttemptMatches(row, attempt)
    );
  }
  function checkHeadroom(row: Work) {
    if (row.schemaVersion === rankingVersion) {
      verifyRankingHeadroom(row);
    } else if (!decisionsHeadroom(row)) {
      refuse('storage_limit');
    }
  }
  function attemptMeter(attempt: Attempt) {
    if (attempt.schemaVersion === rankingDecisionsVersion) {
      const { providerProjectId, model, endpoint } = attempt.request;
      return { providerProjectId, model, endpoint };
    }
    return undefined;
  }

  async function owned(
    tx: Reader,
    owner: Owner,
    id: string,
    binding?: RankingAttemptRef | DecisionsAttemptRef,
  ) {
    const claim = findClaim(owner, id);
    if (
      (claim?.schemaVersion !== rankingVersion &&
        claim?.schemaVersion !== rankingDecisionsVersion) ||
      claim.attemptId !== id ||
      !owner.active
    ) {
      refuse('stale_attempt');
    }
    const attempt = await readAttempt(tx, id, claim.schemaVersion);
    const row = await readWork(tx, attempt.workKey, claim.schemaVersion);
    if (
      !matchesRow(row, attempt) ||
      row.participations.at(-1)?.attemptId !== id ||
      owner.generation !== attempt.ownerGeneration ||
      owner.active.logicalCommandId !== attempt.logicalCommandId ||
      claim.scopeId !== attempt.scopeId ||
      (binding &&
        (binding.schemaVersion !== claim.schemaVersion ||
          !same(binding.request, attempt.request) ||
          !same(binding.participant.identity, row.identity)))
    ) {
      refuse('stale_attempt');
    }
    return { attempt, row };
  }

  async function register(input: RankingRegister | DecisionsRegister) {
    const { identity, rankingInputText, lease, schemaVersion } = input;
    if (typeof rankingInputText !== 'string') {
      return invalidBinding;
    }
    let key: string;
    const state = {
      rankingInputText,
      participations: [],
      accepted: null,
      nextEligibleAtMs: null,
    };
    let newRow: Work;
    if (input.schemaVersion === rankingDecisionsVersion) {
      const { identity, spanMap } = input;
      if (
        !validDecisions(identity) ||
        !sourceBinding(identity, input.source) ||
        !rankingDecisionsSpanMapSchema.safeParse(spanMap).success ||
        !verifyProjection(identity, rankingInputText, spanMap)
      ) {
        return invalidBinding;
      }
      key = decisionsKey(identity);
      newRow = {
        ...state,
        schemaVersion: input.schemaVersion,
        identity,
        sentenceSpans: storeSpans(spanMap),
      };
    } else {
      if (
        !validHistorical(input.identity) ||
        !validRankingInput(rankingInputText, input.identity.inputSha256)
      ) {
        return invalidBinding;
      }
      key = historicalKey(input.identity);
      newRow = {
        ...state,
        schemaVersion: input.schemaVersion,
        identity: input.identity,
      };
    }
    const result = await operations.mutate(
      'register-' + schemaVersion,
      input.operationId,
      input,
      proofSchema,
      async (tx) => {
        const owner = await ownCached(tx, lease, utcNow());
        const cache = getRegisterCache(lease);
        if (input.schemaVersion === rankingDecisionsVersion && input.source) {
          const authority = input.source;
          const expiresAt = await sources.admit(
            tx,
            authority,
            input.identity,
            rankingInputText,
            input.spanMap,
            utcNow(),
            cache,
          );
          const id = authority.member.identity.recordId;
          const root = await sources.inventory(tx, id);
          if (root) {
            if (root.erasing || utcNow() >= root.expiresAt) {
              refuse('source_retirement_pending');
            }
            const existing = await readWork(
              tx,
              root.current.workKey,
              rankingDecisionsVersion,
            );
            if (existing.schemaVersion !== rankingDecisionsVersion) {
              refuse('source_slot_changed');
            }
            if (
              root.current.workKey === key ||
              ((existing.accepted ||
                same(root.current.applicability, authority.member)) &&
                sourceRankingCompatibility(existing.identity) ===
                  sourceRankingCompatibility(input.identity) &&
                existing.rankingInputText === rankingInputText &&
                same(readSpans(existing), input.spanMap))
            ) {
              if (!same(root.current.applicability, authority.member)) {
                tx.put(sources.inventoryRef(id), {
                  ...root,
                  expiresAt: Math.min(root.expiresAt, expiresAt),
                  current: { ...root.current, applicability: authority.member },
                });
              }
              return proof(schemaVersion, 'registered', {
                workKey: root.current.workKey,
              });
            }
            if (root.predecessor || owner.claimed) {
              refuse('source_retirement_pending');
            }
          }
          if ((await tx.get(workRef(key))).exists) {
            refuse('source_orphan_work');
          }
          const acquisition = operations.acquisitionProof();
          checkHeadroom(newRow);
          saveWork(tx, key, newRow);
          tx.put(sources.inventoryRef(id), {
            current: sources.addProof(
              {
                workKey: key,
                applicability: authority.member,
                proofs: [],
                acquisitions: acquisition ? [acquisition] : [],
              },
              input.operationId,
            ),
            predecessor: root?.current ?? null,
            expiresAt: Math.min(root?.expiresAt ?? expiresAt, expiresAt),
          });
          return proof(schemaVersion, 'registered', { workKey: key });
        }
        const current = await tx.get(workRef(key));
        if (current.exists) {
          const row = documentValue(
            current,
            schemaVersion === rankingVersion
              ? rankingWorkSchema.or(decisionsWorkSchema)
              : decisionsWorkSchema,
          );
          if (
            !row ||
            !same(row.identity, identity) ||
            row.rankingInputText !== rankingInputText ||
            row.schemaVersion !== schemaVersion
          ) {
            refuse('work_identity_mismatch');
          }
        } else {
          checkHeadroom(newRow);
          saveWork(tx, key, newRow);
        }
        return proof(schemaVersion, 'registered', { workKey: key });
      },
      input.schemaVersion === rankingDecisionsVersion && input.source
        ? {
            ...groupOptions(lease),
            recordOnlyChanges: true,
            shouldRecord: (value) => value.workKey === key,
            replay: async (tx) => {
              const { source } = input;
              if (source) {
                await sources.requireCurrent(tx, source, utcNow());
                await sources.activeSlot(tx, source, key);
              }
            },
          }
        : groupOptions(lease),
    );
    if (result.kind !== 'confirmed') {
      clearRegisterCache();
    }
    return result;
  }

  async function readResult(
    tx: Reader,
    key: string,
    version: Version,
    current?: string,
  ) {
    const row = await readWork(tx, key, version);
    const attempts: Attempt[] = [];
    for (const { attemptId } of row.participations) {
      const attempt = await readAttempt(tx, attemptId, version);
      if (!matchesRow(row, attempt)) {
        return null;
      }
      attempts.push(attempt);
    }
    const last = attempts.at(-1) ?? null;

    let eligibleAtMs = row.nextEligibleAtMs;
    if (current !== undefined) {
      const previous =
        last && last.logicalCommandId !== current
          ? documentValue(
              await tx.get(commandRef(last.logicalCommandId)),
              commandSchema,
            )
          : null;
      eligibleAtMs = eligibility(row, current, last, previous);
    }
    if (row.schemaVersion === rankingVersion) {
      return {
        ...row,
        attempts: attempts.filter(
          (attempt) => attempt.schemaVersion === rankingVersion,
        ),
        eligibleAtMs,
      };
    }
    const { sentenceSpans, ...visible } = row;
    return {
      ...visible,
      spanMap: readSpans({ sentenceSpans }),
      attempts: attempts.filter(
        (attempt) => attempt.schemaVersion === rankingDecisionsVersion,
      ),
      eligibleAtMs,
    };
  }

  async function readCase(
    input: RankingRead | DecisionsRead,
  ): Promise<RankingCaseReadback | DecisionsCaseReadback | null> {
    const historical = input.schemaVersion === rankingVersion;
    if (
      historical
        ? !validHistorical(input.identity)
        : !validDecisions(input.identity) ||
          !sourceBinding(input.identity, input.source)
    ) {
      return null;
    }
    const key = historical
      ? historicalKey(input.identity)
      : decisionsKey(input.identity);
    try {
      return await operations.readSnapshot(async (tx) => {
        if (input.schemaVersion === rankingDecisionsVersion && input.source) {
          const utc = utcNow();
          await sources.requireCurrent(tx, input.source, utc);
          const root = await sources.inventory(
            tx,
            input.source.member.identity.recordId,
          );
          if (
            !root ||
            root.erasing ||
            utc >= root.expiresAt ||
            !same(root.current.applicability, input.source.member)
          ) {
            return null;
          }
          const result = await readResult(
            tx,
            root.current.workKey,
            input.schemaVersion,
            input.forLogicalCommand,
          );
          return result?.schemaVersion === rankingDecisionsVersion &&
            sourceRankingCompatibility(result.identity) ===
              sourceRankingCompatibility(input.identity)
            ? result
            : null;
        }
        return readResult(
          tx,
          key,
          input.schemaVersion,
          input.forLogicalCommand,
        );
      });
    } catch {
      return null;
    }
  }

  async function reserve(input: RankingReserve | DecisionsReserve) {
    return serializeOwnerTx(() => reserveOnce(input));
  }

  async function reserveOnce(input: RankingReserve | DecisionsReserve) {
    const { lease, scopeId, ledgerGeneration, charge, schemaVersion } = input;
    const historical = schemaVersion === rankingVersion;
    if (
      !validBinding(input) ||
      !screeningBoundSchema.safeParse(charge).success ||
      charge.requests !== 1 ||
      charge.completionTokens !== (historical ? 1_200 : 0) ||
      (!historical &&
        !rankingDecisionsMeterBindingSchema.safeParse(input.meterBinding)
          .success) ||
      charge.inputTokens <= 0 ||
      !screeningQuotaIdSchema.safeParse(scopeId).success ||
      !screeningQuotaIdSchema.safeParse(ledgerGeneration).success ||
      !operations.canFinalizeGroup(lease)
    ) {
      return invalidBinding;
    }
    const key = historical
      ? historicalKey(input.participant.identity)
      : decisionsKey(input.participant.identity);
    const result = await operations.mutate(
      'reserve-' + schemaVersion,
      input.operationId,
      input,
      reservationProofSchema,
      async (tx) => {
        const utc = utcNow();
        const owner = await own(tx, lease, utc);
        const existingClaims = ownerClaims(owner);
        const canAddSlot =
          !historical &&
          existingClaims.length < screeningLimits.maxConcurrency &&
          existingClaims.every(
            (claim) => claim.schemaVersion === rankingDecisionsVersion,
          );
        if (
          (existingClaims.length > 0 && !canAddSlot) ||
          !operations.canFinalizeGroup(lease)
        ) {
          refuse('work_unavailable');
        }
        const row = await readWork(tx, key, schemaVersion);
        const source =
          input.schemaVersion === rankingDecisionsVersion
            ? input.source
            : undefined;
        const inventory = source
          ? await checkSource(tx, source, key, utc)
          : null;
        checkHeadroom(row);
        if (!historical && row.schemaVersion === rankingDecisionsVersion) {
          const expected = verifyProjection(
            row.identity,
            row.rankingInputText,
            readSpans(row),
          );
          const { providerProjectId, model, endpoint } = row.identity;
          if (
            !expected ||
            !same(input.meterBinding, { providerProjectId, model, endpoint }) ||
            !same(input.request, expected.request) ||
            !same(charge, expected.charge)
          ) {
            refuse('invalid_ranking_binding');
          }
        }
        const previous = row.participations.at(-1);
        const last = previous
          ? await readAttempt(tx, previous.attemptId, schemaVersion)
          : null;
        if (last && !matchesRow(row, last)) {
          refuse('work_unavailable');
        }
        const priorCommand =
          last && last.logicalCommandId !== lease.logicalCommandId
            ? await getCommand(tx, last.logicalCommandId)
            : null;
        const due = eligibility(
          row,
          lease.logicalCommandId,
          last,
          priorCommand,
        );
        if (due === null || utc < due) {
          refuse('retry_deferred');
        }
        const command = await getCommand(tx, lease.logicalCommandId);
        const debit = reserveCommandDebit(command, charge, utc);
        const balance = await quota(
          tx,
          scopeId,
          historical ? undefined : input.meterBinding,
        );
        if (balance.allowance.generation !== ledgerGeneration) {
          refuse('quota_unavailable');
        }
        const reserved = reserveQuota(balance, charge, utc);
        if (!reserved) {
          if (source) {
            refuse('quota_exhausted');
          }
          return null;
        }
        const id = hashIngestionJson([
          namespace,
          schemaVersion,
          key,
          lease.generation,
          input.operationId,
        ]);
        const ordinal = row.participations.length + 1;
        const attempt = {
          id,
          workKey: key,
          identityDigest: hashIngestionJson(row.identity),
          ordinal,
          logicalCommandId: lease.logicalCommandId,
          ownerGeneration: owner.generation,
          scopeId,
          ledgerGeneration,
          charge,
          meterFingerprint: meterFingerprint(balance),
          state: 'reserved',
        } as const;
        if (historical) {
          saveAttempt(tx, {
            ...attempt,
            schemaVersion,
            request: input.request,
          });
        } else {
          saveAttempt(tx, {
            ...attempt,
            schemaVersion,
            request: input.request,
          });
        }
        saveWork(tx, key, {
          ...row,
          nextEligibleAtMs: null,
          participations: [
            ...row.participations,
            {
              ordinal,
              attemptId: id,
              logicalCommandId: lease.logicalCommandId,
              localId: 'p1',
            },
          ],
        });
        tx.put(commandRef(lease.logicalCommandId), { ...command, debit });
        tx.put(quotaRef(scopeId), reserved);
        tx.put(ownerRef, {
          ...owner,
          claimed: withClaim(owner, { schemaVersion, scopeId, attemptId: id }),
          lastUtc: utc,
        });
        invalidateOwner();
        if (source && inventory) {
          const acquisition = operations.acquisitionProof();
          const acquisitions = [
            ...new Set([
              ...inventory.current.acquisitions,
              ...(acquisition ? [acquisition] : []),
            ]),
          ];
          tx.put(sources.inventoryRef(source.member.identity.recordId), {
            ...inventory,
            current: sources.addProof(
              { ...inventory.current, acquisitions },
              input.operationId,
            ),
          });
        }
        return proof(schemaVersion, 'reserved', { attemptId: id });
      },
      {
        ...groupOptions(lease),
        maxAttempts: Math.max(5, screeningLimits.maxConcurrency + 2),
        replay: async (tx) => {
          if (input.schemaVersion === rankingDecisionsVersion && input.source) {
            await own(tx, lease, utcNow());
            await checkSource(tx, input.source, key, utcNow());
          }
        },
      },
    );
    if (result.kind === 'confirmed') {
      if (!result.value) {
        return { kind: 'refused', reason: 'quota_exhausted' } as const;
      }
      operations.noteGroupClaim(lease, true);
      return { kind: 'confirmed', value: result.value } as const;
    }
    if (result.kind === 'uncertain') {
      operations.noteGroupClaim(lease, true);
    }
    return result;
  }

  async function authorize(input: RankingAuthorize | DecisionsAuthorize) {
    return serializeOwnerTx(() => authorizeOnce(input));
  }

  async function authorizeOnce(input: RankingAuthorize | DecisionsAuthorize) {
    const { lease, attemptId, expectedCharge, schemaVersion } = input;
    if (
      !validBinding(input) ||
      !screeningHash.safeParse(attemptId).success ||
      !screeningBoundSchema.safeParse(expectedCharge).success
    ) {
      return invalidBinding;
    }
    const deadline = Math.min(
      input.deadlineMs ?? Infinity,
      workDeadline(lease),
    );
    const source =
      input.schemaVersion === rankingDecisionsVersion
        ? input.source
        : undefined;
    const abandonState = { hasRemainingClaims: false };
    const result = await operations.mutate(
      'authorize-' + schemaVersion,
      input.operationId,
      input,
      proofSchema.nullable(),
      async (tx) => {
        const utc = utcNow();
        const owner = await own(tx, lease, utc);
        const { attempt } = await owned(tx, owner, attemptId, input);
        if (
          attempt.state !== 'reserved' ||
          !same(attempt.charge, expectedCharge) ||
          !operations.canFinalizeGroup(lease)
        ) {
          refuse('stale_attempt');
        }
        const inventory = source
          ? await sources.activeSlot(tx, source, attempt.workKey)
          : null;
        if (
          source &&
          inventory &&
          (utc >= inventory.expiresAt ||
            !same(
              (await sources.current(tx, source.member, utc))?.authority ??
                null,
              source,
            ))
        ) {
          const command = await getCommand(tx, lease.logicalCommandId);
          const updated = await abandon(tx, owner, attemptId, utc, command);
          const remainingClaims = withoutClaim(owner, attemptId);
          abandonState.hasRemainingClaims = remainingClaims !== null;
          tx.put(commandRef(lease.logicalCommandId), updated);
          tx.put(ownerRef, {
            ...owner,
            lastUtc: utc,
            claimed: remainingClaims,
          });
          invalidateOwner();
          return null;
        }
        const command = await getCommand(tx, lease.logicalCommandId);
        let balance: Quota;
        let authorizationUntilUtcMs: number;
        try {
          balance = await quota(tx, attempt.scopeId, attemptMeter(attempt));
          authorizationUntilUtcMs = dispatchWindowEnd(
            balance,
            command,
            attempt.meterFingerprint,
            utc,
          );
        } catch (error) {
          if (attempt.schemaVersion === rankingDecisionsVersion) {
            const updated = await abandon(tx, owner, attemptId, utc, command);
            const remainingClaims = withoutClaim(owner, attemptId);
            abandonState.hasRemainingClaims = remainingClaims !== null;
            tx.put(commandRef(lease.logicalCommandId), updated);
            tx.put(ownerRef, {
              ...owner,
              lastUtc: utc,
              claimed: remainingClaims,
            });
            invalidateOwner();
            return null;
          }
          throw error;
        }
        const now = controls.now();
        const authorizationUntilMs = Math.floor(
          Math.min(deadline, now + authorizationUntilUtcMs - utc),
        );
        if (authorizationUntilMs <= now) {
          if (attempt.schemaVersion === rankingDecisionsVersion) {
            const updated = await abandon(tx, owner, attemptId, utc, command);
            const remainingClaims = withoutClaim(owner, attemptId);
            abandonState.hasRemainingClaims = remainingClaims !== null;
            tx.put(commandRef(lease.logicalCommandId), updated);
            tx.put(ownerRef, {
              ...owner,
              lastUtc: utc,
              claimed: remainingClaims,
            });
            invalidateOwner();
            return null;
          }
          refuse('time_limit');
        }
        saveAttempt(tx, {
          ...attempt,
          state: 'authorized',
          authorizationUntilMs,
          authorizationUntilUtcMs,
        });
        tx.put(ownerRef, { ...owner, lastUtc: utc });
        tx.put(quotaRef(attempt.scopeId), {
          ...balance,
          lastUtc: utc,
          ...(attempt.schemaVersion === rankingDecisionsVersion
            ? {}
            : {
                allowance: {
                  ...balance.allowance,
                  nextEligibleAtMs: utc + retryMs,
                },
              }),
        });
        if (source && inventory) {
          tx.put(sources.inventoryRef(source.member.identity.recordId), {
            ...inventory,
            current: sources.addProof(inventory.current, input.operationId),
          });
        }
        return proof(schemaVersion, 'authorized', {
          attemptId,
          authorizationUntilMs,
          authorizationUntilUtcMs,
        });
      },
      {
        ...groupOptions(lease),
        deadline,
        shouldRecord: (value) => value !== null,
        replay: async (tx) => {
          const utc = utcNow();
          const owner = await own(tx, lease, utc);
          const { attempt } = await owned(tx, owner, attemptId, input);
          if (source) {
            await checkSource(tx, source, attempt.workKey, utc);
          }
          const balance = await quota(
            tx,
            attempt.scopeId,
            attemptMeter(attempt),
          );
          windowCutoff(balance, utc);
          if (
            attempt.state !== 'authorized' ||
            !same(expectedCharge, attempt.charge) ||
            meterFingerprint(balance) !== attempt.meterFingerprint ||
            controls.now() >= (attempt.authorizationUntilMs ?? 0)
          ) {
            refuse('stale_attempt');
          }
        },
      },
    );
    if (result.kind !== 'confirmed') {
      return result;
    }
    if (result.value === null) {
      if (!abandonState.hasRemainingClaims) {
        operations.noteGroupClaim(lease, false);
      }
      return invalidBinding;
    }
    return { kind: 'confirmed', value: result.value } as const;
  }

  async function confirm(input: RankingConfirm | DecisionsConfirm) {
    const cancelled = () => controls.signal.aborted;
    const { lease, attemptId, scopeId, ledgerGeneration, expectedCharge } =
      input;
    const deadline = Math.min(
      input.deadlineMs ?? Infinity,
      workDeadline(lease),
    );
    if (
      !validBinding(input) ||
      !screeningHash.safeParse(attemptId).success ||
      !screeningQuotaIdSchema.safeParse(scopeId).success ||
      !screeningBoundSchema.safeParse(expectedCharge).success ||
      !operations.hasLease(lease) ||
      cancelled()
    ) {
      return false;
    }
    try {
      const read = async (tx: Reader) => {
        const owner = currentOwner(
          documentValue(await tx.get(ownerRef), ownerSchema),
          lease,
          utcNow(),
        );
        const { attempt } = await owned(tx, owner, attemptId, input);
        if (input.schemaVersion === rankingDecisionsVersion && input.source) {
          await checkSource(tx, input.source, attempt.workKey, utcNow());
        }
        const expectedMeter = attemptMeter(attempt);
        if (
          input.schemaVersion === rankingDecisionsVersion &&
          !same(expectedMeter ?? null, input.meterBinding)
        ) {
          return false;
        }
        const balance = readQuota(
          await tx.get(quotaRef(scopeId)),
          scopeId,
          expectedMeter,
        );
        const freshOwner = currentOwner(
          documentValue(await tx.get(ownerRef), ownerSchema),
          lease,
          utcNow(),
        );
        const utc = utcNow();
        windowCutoff(balance, utc);
        return (
          same(findClaim(freshOwner, attemptId), findClaim(owner, attemptId)) &&
          !cancelled() &&
          attempt.state === 'authorized' &&
          attempt.scopeId === scopeId &&
          attempt.ledgerGeneration === ledgerGeneration &&
          balance.allowance.generation === ledgerGeneration &&
          attempt.meterFingerprint === meterFingerprint(balance) &&
          same(attempt.charge, expectedCharge) &&
          utc < (attempt.authorizationUntilUtcMs ?? 0) &&
          controls.now() < (attempt.authorizationUntilMs ?? 0) &&
          beforeProtectedCutoff(
            utc,
            freshOwner.active?.commandUtcDeadline ?? null,
          )
        );
      };
      if (input.schemaVersion === rankingDecisionsVersion && input.source) {
        return await operations.readSnapshot(read);
      }
      return await read({
        get: (ref: Parameters<typeof operations.read>[0]) =>
          operations.read(ref, deadline),
      });
    } catch {
      return false;
    }
  }

  function storeSettlement(
    tx: ScreeningTransaction,
    row: Work,
    attempt: Attempt,
    receipt: Receipt,
    metering: NonNullable<RankingAttempt['metering']>,
    observation: RankingWorkRow['participations'][number]['observation'],
    accepted: number | RankingDecisionsResult | null,
    eligibleAt: number | null,
  ) {
    const last = row.participations.at(-1);
    if (last?.attemptId !== attempt.id) {
      refuse('stale_attempt');
    }
    const settled = {
      ...attempt,
      state: 'settled' as const,
      metering,
    };
    const finalEntry = {
      ...last,
      disposition:
        accepted === null ? ('unresolved' as const) : ('accepted' as const),
      ...(observation ? { observation } : {}),
    };
    if (
      row.schemaVersion === rankingVersion &&
      settled.schemaVersion === rankingVersion
    ) {
      saveAttempt(tx, {
        ...settled,
        ...(observation
          ? { observationDigest: hashIngestionJson(observation) }
          : {}),
        receipt: rankingReceiptSchema.parse(receipt),
      });
      saveWork(tx, attempt.workKey, {
        ...row,
        participations: [...row.participations.slice(0, -1), finalEntry],
        accepted:
          typeof accepted === 'number'
            ? { attemptId: attempt.id, score: accepted }
            : null,
        nextEligibleAtMs: eligibleAt,
      });
    } else if (
      row.schemaVersion === rankingDecisionsVersion &&
      settled.schemaVersion === rankingDecisionsVersion
    ) {
      const result = typeof accepted === 'object' ? accepted : null;
      const observationDigest = decisionsObservationDigest(finalEntry, result);
      saveAttempt(tx, {
        ...settled,
        ...(observationDigest === undefined ? {} : { observationDigest }),
        receipt: rankingDecisionsReceiptSchema.parse(receipt),
      });
      saveWork(tx, attempt.workKey, {
        ...row,
        participations: [...row.participations.slice(0, -1), finalEntry],
        accepted: result,
        nextEligibleAtMs: eligibleAt,
      });
    } else {
      refuse('stale_attempt');
    }
  }

  async function settle(input: RankingSettle | DecisionsSettle) {
    return serializeOwnerTx(() => settleOnce(input));
  }

  async function settleOnce(input: RankingSettle | DecisionsSettle) {
    const { lease, attemptId, publicationAllowed, ...witness } = input;
    const { schemaVersion } = input;
    const historical = schemaVersion === rankingVersion;
    const source =
      input.schemaVersion === rankingDecisionsVersion
        ? input.source
        : undefined;
    const physical = historical
      ? rankingReceiptSchema.safeParse(input.receipt)
      : rankingDecisionsReceiptSchema.safeParse(input.receipt);
    const structural = historical
      ? rankingSettlementObservationSchema
          .nullable()
          .safeParse(input.observation)
      : rankingDecisionsObservationSchema
          .nullable()
          .safeParse(input.observation);
    if (
      !validBinding(input) ||
      !screeningHash.safeParse(attemptId).success ||
      !physical.success ||
      !structural.success
    ) {
      return invalidBinding;
    }
    const receipt = physical.data;
    const received = structural.data;
    const attributableReceipt =
      receipt.delivery === 'responded' &&
      receipt.observedStart &&
      receipt.envelope === 'attributable' &&
      receipt.receiptDigest !== undefined;
    const attributable =
      attributableReceipt && receipt.completion === 'evidenced';
    let reason: string | undefined;
    if (historical && received) {
      reason = received.result?.reason;
      if (reason === undefined && 'reason' in received) {
        reason = received.reason;
      }
    }
    const observedReason = reason === undefined ? {} : { reason };
    const observation =
      attributable && received?.attributable
        ? {
            expectedId: received.expectedId,
            attributable: true,
            rawScore: received.rawScore,
            disposition: received.disposition,
            ...observedReason,
          }
        : undefined;
    const publicationOpen = () =>
      controls.now() < workDeadline(lease) && !controls.signal.aborted;
    const result = await operations.mutate(
      'settle-' + schemaVersion,
      input.operationId,
      { lease, attemptId, ...witness },
      proofSchema,
      async (tx) => {
        const owner = await own(tx, lease, utcNow());
        const { attempt, row } = await owned(tx, owner, attemptId, input);
        const inventory = source
          ? await sources.activeSlot(tx, source, attempt.workKey)
          : null;
        const authorityCurrent =
          !source ||
          (inventory &&
            utcNow() < inventory.expiresAt &&
            same(
              (await sources.current(tx, source.member, utcNow()))?.authority ??
                null,
              source,
            ));
        if (attempt.state !== 'authorized') {
          refuse('stale_attempt');
        }
        const command = await getCommand(tx, lease.logicalCommandId);
        const balance = await quota(tx, attempt.scopeId, attemptMeter(attempt));
        const utc = utcNow();
        currentOwner(owner, lease, utc);
        const cooldown =
          receipt.status === 429 && receipt.retryAfterMs !== undefined
            ? screeningQuotaTimeSchema.safeParse(utc + receipt.retryAfterMs)
                .data
            : undefined;
        let usage = receipt.metering;
        if (
          !historical &&
          usage.kind === 'reliable' &&
          (usage.exact.completionTokens !== 0 || !attributableReceipt)
        ) {
          usage = {
            kind: 'contradictory',
            exact: {},
            lowerBound: usage.exact,
            unrepresentable: [],
          };
        }
        const metered = reconcileScreeningMeter(
          command,
          balance,
          attempt.meterFingerprint,
          attempt.charge,
          usage,
          receipt.delivery,
          utc,
          cooldown,
          receipt.status === 429 && cooldown === undefined,
        );
        const publish =
          authorityCurrent &&
          publicationOpen() &&
          attributable &&
          receipt.disposition === 'completed' &&
          receipt.terminal === 'verified' &&
          (!historical || usage.kind === 'reliable') &&
          metered.trusted &&
          !metered.quota.closed &&
          controls.now() < (attempt.authorizationUntilMs ?? 0) &&
          beforeProtectedCutoff(
            utc,
            owner.active?.commandUtcDeadline ?? null,
          ) &&
          (publicationAllowed?.() ?? true);
        let accepted: number | RankingDecisionsResult | null = null;
        if (publish && received?.result) {
          if (historical && 'score' in received.result) {
            accepted = received.result.score;
          } else if (
            row.schemaVersion === rankingDecisionsVersion &&
            'rawScore' in received.result &&
            matchesExcerpt(received.result, readSpans(row))
          ) {
            accepted = received.result;
          }
        }
        const retryable =
          !metered.quota.closed &&
          received?.disposition !== 'invalid_response' &&
          (receipt.status === 429
            ? cooldown !== undefined
            : retryScope(receipt) !== null);
        const eligibleAt =
          retryable && row.participations.length < 4
            ? Math.max(utc + retryMs, cooldown ?? 0)
            : null;
        storeSettlement(
          tx,
          row,
          attempt,
          receipt,
          {
            ...metered.settlement,
            unrepresentable: [...metered.settlement.unrepresentable],
          },
          observation,
          accepted,
          eligibleAt,
        );
        tx.put(commandRef(lease.logicalCommandId), metered.command);
        tx.put(quotaRef(attempt.scopeId), metered.quota);
        const remainingClaims = withoutClaim(owner, attemptId);
        tx.put(ownerRef, { ...owner, lastUtc: utc, claimed: remainingClaims });
        invalidateOwner();
        if (source && inventory) {
          const acceptedProof = accepted
            ? sources.proofKey(input.operationId)
            : undefined;
          tx.put(sources.inventoryRef(source.member.identity.recordId), {
            ...inventory,
            current: sources.addProof(
              {
                ...inventory.current,
                ...(acceptedProof ? { acceptedProof } : {}),
              },
              input.operationId,
            ),
          });
        }
        return proof(schemaVersion, 'settled', { attemptId });
      },
      {
        deadline: finalDeadline(lease),
        witnessBytes: witnessBytesV3,
        replay: async (tx) => {
          if (source) {
            const attempt = await readAttempt(tx, attemptId, schemaVersion);
            await checkSource(tx, source, attempt.workKey, utcNow());
          }
        },
        finalization:
          !publicationOpen() ||
          operations.useProtectedGroupSettlement(lease) === true,
      },
    );
    if (result.kind === 'confirmed') {
      operations.noteGroupClaim(lease, false);
    }
    return result;
  }

  async function abandon(
    tx: ScreeningTransaction,
    owner: Owner,
    id: string,
    utc: number,
    command: Command,
  ) {
    const { attempt, row } = await owned(tx, owner, id);
    if (attempt.state === 'authorized') {
      const decisions = attempt.schemaVersion === rankingDecisionsVersion;
      if (decisions) {
        // A lost settlement can hide usage above the reservation. Closing the
        // original meter with the abandoned claim requires verified recovery.
        const ref = quotaRef(attempt.scopeId);
        const parsed = quotaSchema.safeParse((await tx.get(ref)).data());
        if (parsed.success) {
          const balance = parsed.data;
          if (
            balance.datasetId !== datasetId ||
            balance.allowance.scopeId !== attempt.scopeId ||
            meterFingerprint(balance) !== attempt.meterFingerprint
          ) {
            refuse('quota_unavailable');
          }
          tx.put(ref, {
            ...balance,
            closed: true,
            lastUtc: Math.max(balance.lastUtc, utc),
          });
        }
      }
      storeSettlement(
        tx,
        row,
        attempt,
        lostReceipt,
        {
          kind: 'absent',
          exact: {},
          lowerBound: {},
          unrepresentable: [],
          reservation: attempt.charge,
          effectiveDebit: attempt.charge,
          uncertainLiability: attempt.charge,
        },
        undefined,
        null,
        row.participations.length < 4 ? utc + retryMs : null,
      );
      return command;
    }
    if (attempt.state !== 'reserved') {
      refuse('stale_attempt');
    }
    const snapshot = await tx.get(quotaRef(attempt.scopeId));
    let updated = command;
    try {
      const balance = readQuota(
        snapshot,
        attempt.scopeId,
        attemptMeter(attempt),
      );
      if (trustworthyCredit(balance, attempt.meterFingerprint, utc)) {
        tx.put(
          quotaRef(attempt.scopeId),
          reconcileQuota(
            balance,
            attempt.charge,
            emptyScreeningCharge,
            true,
            utc,
            undefined,
          ),
        );
        updated = commandChargeAfter(
          command,
          attempt.charge,
          emptyScreeningCharge,
          true,
        );
      }
    } catch {
      // An unavailable ledger cannot establish a credit.
    }
    saveWork(tx, attempt.workKey, {
      ...row,
      participations: row.participations.slice(0, -1),
      nextEligibleAtMs: utc + retryMs,
    });
    saveAttempt(tx, { ...attempt, state: 'abandoned' });
    return updated;
  }

  async function abandonMany(
    tx: ScreeningTransaction,
    owner: Owner,
    ids: readonly string[],
    utc: number,
    command: Command,
  ) {
    // Phase 1: execute all Firestore reads before any writes.
    const entries = [];
    const quotaByScope = new Map<string, Quota | null>();
    for (const id of ids) {
      const { attempt, row } = await owned(tx, owner, id);
      entries.push({ attempt, row });
      if (!quotaByScope.has(attempt.scopeId)) {
        const snapshot = await tx.get(quotaRef(attempt.scopeId));
        if (attempt.state === 'authorized') {
          const decisions = attempt.schemaVersion === rankingDecisionsVersion;
          if (decisions) {
            const parsed = quotaSchema.safeParse(snapshot.data());
            quotaByScope.set(
              attempt.scopeId,
              parsed.success ? parsed.data : null,
            );
          } else {
            quotaByScope.set(attempt.scopeId, null);
          }
        } else if (attempt.state === 'reserved') {
          try {
            quotaByScope.set(
              attempt.scopeId,
              readQuota(snapshot, attempt.scopeId, attemptMeter(attempt)),
            );
          } catch {
            quotaByScope.set(attempt.scopeId, null);
          }
        } else {
          refuse('stale_attempt');
        }
      }
    }

    // Phase 2: accumulate quota and command updates and emit all writes.
    let updated = command;
    const dirtyScopes = new Set<string>();
    for (const { attempt, row } of entries) {
      if (attempt.state === 'authorized') {
        if (attempt.schemaVersion === rankingDecisionsVersion) {
          const balance = quotaByScope.get(attempt.scopeId);
          if (balance) {
            if (
              balance.datasetId !== datasetId ||
              balance.allowance.scopeId !== attempt.scopeId ||
              meterFingerprint(balance) !== attempt.meterFingerprint
            ) {
              refuse('quota_unavailable');
            }
            quotaByScope.set(attempt.scopeId, {
              ...balance,
              closed: true,
              lastUtc: Math.max(balance.lastUtc, utc),
            });
            dirtyScopes.add(attempt.scopeId);
          }
        }
        storeSettlement(
          tx,
          row,
          attempt,
          lostReceipt,
          {
            kind: 'absent',
            exact: {},
            lowerBound: {},
            unrepresentable: [],
            reservation: attempt.charge,
            effectiveDebit: attempt.charge,
            uncertainLiability: attempt.charge,
          },
          undefined,
          null,
          row.participations.length < 4 ? utc + retryMs : null,
        );
      } else {
        const balance = quotaByScope.get(attempt.scopeId);
        if (
          balance &&
          trustworthyCredit(balance, attempt.meterFingerprint, utc)
        ) {
          quotaByScope.set(
            attempt.scopeId,
            reconcileQuota(
              balance,
              attempt.charge,
              emptyScreeningCharge,
              true,
              utc,
              undefined,
            ),
          );
          dirtyScopes.add(attempt.scopeId);
          updated = commandChargeAfter(
            updated,
            attempt.charge,
            emptyScreeningCharge,
            true,
          );
        }
        saveWork(tx, attempt.workKey, {
          ...row,
          participations: row.participations.slice(0, -1),
          nextEligibleAtMs: utc + retryMs,
        });
        saveAttempt(tx, { ...attempt, state: 'abandoned' });
      }
    }
    for (const scopeId of dirtyScopes) {
      const balance = quotaByScope.get(scopeId);
      if (balance) {
        tx.put(quotaRef(scopeId), balance);
      }
    }
    return updated;
  }

  return {
    register,
    readCase,
    readResult,
    reserve,
    authorize,
    confirm,
    settle,
    abandon,
    abandonMany,
  };
}

export type RankingOperations = ReturnType<typeof createRankingOperations>;
