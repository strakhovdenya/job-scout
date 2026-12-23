import type { Firestore } from '@google-cloud/firestore';
import {
  fixtureSourceAuthoritySchema,
  fixtureSourceAuthorityRecordSchema,
  hashIngestionJson,
  matchesRankingDecisionsVacancy,
  permitsSourceRanking,
  rankingDecisionsVersion,
  sourceInventorySchema,
  sourceRankingSlotSchema,
  type SourceRankingSlot,
  sourceRankingCampaign,
  sourceRankingMember,
  sourceRankingMemberSchema,
  sourceRankingObservation,
  sourceRankingRetention,
  type RankingDecisionsIdentity,
  type RankingDecisionsSpanMap,
  type IngestedVacancy,
  type FixtureSourceAuthority,
  type SourceKey,
  type SourceRankingMember,
} from '@job-scout/core';
import {
  ingestionDocuments,
  publicHealth,
  readControl,
  readSource,
} from '../ingestion/documents.ts';
import { readVacancy } from '../ingestion/vacancy-write.ts';
import { same } from './repository-storage.ts';
import type { ScreeningTarget } from './contracts.ts';
import {
  documentValue,
  refuse,
  type ScreeningTransaction,
} from './transactions.ts';

type Reader = Pick<ScreeningTransaction, 'get'>;
export interface SourceInvariantCache {
  control?: ReturnType<typeof readControl>;
  source?: ReturnType<typeof readSource>;
  sources?: Partial<Record<SourceKey, ReturnType<typeof readSource>>>;
}
export function sourceWorkKey(
  namespace: string,
  identity: RankingDecisionsIdentity,
) {
  return hashIngestionJson([
    namespace,
    'source',
    rankingDecisionsVersion,
    identity,
  ]);
}

export function sourceRankingRecords(
  db: Firestore,
  namespace: string,
  datasetId: string,
  committedStatus?: ScreeningTarget['committedJobicyStatus'],
) {
  const ingestion = ingestionDocuments(db);
  const authorityRef = (id: string) =>
    db.collection('screeningSourceAuthority').doc(namespace + '-' + id);
  const inventoryRef = (id: string) =>
    db.collection('screeningSourceInventory').doc(namespace + '-' + id);

  async function readEvidence(
    tx: Reader,
    vacancy: IngestedVacancy,
    fingerprint: string | null,
    utc: number,
  ) {
    if (committedStatus) {
      if (vacancy.identity.source === 'himalayas') {
        const observedMs = Date.parse(vacancy.observedAt);
        if (
          (vacancy.expiresAt !== null &&
            Date.parse(vacancy.expiresAt) <= utc) ||
          observedMs > utc ||
          utc >= observedMs + 86_400_000
        ) {
          return null;
        }
        return fixtureSourceAuthoritySchema.parse({
          member: sourceRankingMember(datasetId, vacancy),
          permission: 'controlled_offline',
          state: 'active',
          providerCheckedAt: vacancy.observedAt,
          receivedAt: vacancy.observedAt,
        });
      }
      const { checkedAt, providerCheckedAt, reason } = vacancy.availability;
      if (
        fingerprint !== committedStatus.policyFingerprint ||
        vacancy.origin.policyRevision !== committedStatus.policyRevision ||
        utc >= committedStatus.validUntilMs ||
        vacancy.statusPendingReason !== null ||
        checkedAt === null ||
        providerCheckedAt === null ||
        (vacancy.changedAt !== null && checkedAt <= vacancy.changedAt) ||
        Date.parse(providerCheckedAt) > utc ||
        Date.parse(checkedAt) > utc ||
        utc >= Date.parse(providerCheckedAt) + 86_400_000 ||
        (reason !== 'jobicy_active' && reason !== 'jobicy_closed')
      ) {
        return null;
      }
      return fixtureSourceAuthoritySchema.parse({
        member: sourceRankingMember(datasetId, vacancy),
        permission: 'controlled_offline',
        state: reason === 'jobicy_active' ? 'active' : 'unavailable',
        providerCheckedAt,
        receivedAt: checkedAt,
      });
    }
    const stored = documentValue(
      await tx.get(authorityRef(vacancy.identity.recordId)),
      fixtureSourceAuthorityRecordSchema,
    );
    return stored?.policyFingerprint === fingerprint ? stored.evidence : null;
  }

  async function readAuthority(
    tx: Reader,
    member: SourceRankingMember,
    utc: number,
    cache?: SourceInvariantCache,
  ) {
    if (!sourceRankingMemberSchema.safeParse(member).success) {
      return null;
    }
    const id = member.identity.recordId;
    const control =
      cache?.control !== undefined
        ? cache.control
        : readControl(await tx.get(ingestion.control));
    if (cache && cache.control === undefined && control) {
      cache.control = control;
    }
    if (
      control?.datasetId !== datasetId ||
      control.cleanup.kind !== 'clear' ||
      member.datasetId !== datasetId
    ) {
      return null;
    }
    const vacancy = readVacancy(await tx.get(ingestion.vacancies.doc(id)));
    const sourceKey = member.identity.source;
    let source = cache?.sources?.[sourceKey];
    if (source === undefined && sourceKey === 'jobicy') {
      source = cache?.source;
    }
    if (source === undefined) {
      source = readSource(await tx.get(ingestion.source(sourceKey)), sourceKey);
    }
    if (cache && cache.sources?.[sourceKey] === undefined && source) {
      cache.sources ??= {};
      cache.sources[sourceKey] = source;
      if (sourceKey === 'jobicy' && cache.source === undefined) {
        cache.source = source;
      }
    }
    if (
      !vacancy ||
      !source ||
      !same(sourceRankingMember(datasetId, vacancy), member)
    ) {
      return null;
    }
    const authority = await readEvidence(
      tx,
      vacancy,
      source.lastPolicyFingerprint,
      utc,
    );
    return { vacancy, health: publicHealth(source), authority };
  }

  async function current(
    tx: Reader,
    member: SourceRankingMember,
    utc: number,
    cache?: SourceInvariantCache,
  ) {
    const record = await readAuthority(tx, member, utc, cache);
    if (
      record &&
      permitsSourceRanking(
        datasetId,
        record.vacancy,
        record.health,
        record.authority,
        utc,
      )
    ) {
      return { ...record, authority: record.authority };
    }
    return null;
  }

  async function requireCurrent(
    tx: Reader,
    expected: FixtureSourceAuthority,
    utc: number,
    cache?: SourceInvariantCache,
  ) {
    if (!fixtureSourceAuthoritySchema.safeParse(expected).success) {
      refuse('source_binding_mismatch');
    }
    const record = await current(tx, expected.member, utc, cache);
    if (!record || !same(record.authority, expected)) {
      refuse('source_authority_changed');
    }
    return record.vacancy;
  }

  function inventory(tx: Reader, id: string) {
    return tx
      .get(inventoryRef(id))
      .then((doc) => documentValue(doc, sourceInventorySchema));
  }

  function requireBinding(
    identity: RankingDecisionsIdentity,
    authority: FixtureSourceAuthority,
  ) {
    if (
      !fixtureSourceAuthoritySchema.safeParse(authority).success ||
      identity.campaignId !== sourceRankingCampaign ||
      identity.caseId !== authority.member.identity.recordId ||
      identity.datasetId !== datasetId ||
      authority.member.datasetId !== datasetId ||
      identity.revision !== authority.member.revision
    ) {
      refuse('source_binding_mismatch');
    }
  }

  async function admit(
    tx: Reader,
    authority: FixtureSourceAuthority,
    identity: RankingDecisionsIdentity,
    text: string,
    spanMap: RankingDecisionsSpanMap,
    utc: number,
    cache?: SourceInvariantCache,
  ) {
    requireBinding(identity, authority);
    const vacancy = await requireCurrent(tx, authority, utc, cache);
    if (
      identity.provenance !==
        hashIngestionJson(sourceRankingObservation(vacancy)) ||
      !matchesRankingDecisionsVacancy(vacancy.content, text, spanMap)
    ) {
      refuse('source_projection_mismatch');
    }
    return sourceRankingRetention(vacancy);
  }

  function proofKey(operationId: string) {
    return hashIngestionJson([namespace, operationId]);
  }

  function addProof(slot: SourceRankingSlot, operationId: string) {
    const key = proofKey(operationId);
    if (slot.proofs.includes(key)) {
      return slot;
    }
    return sourceRankingSlotSchema.parse({
      ...slot,
      proofs: [...slot.proofs, key],
    });
  }

  async function activeSlot(
    tx: Reader,
    authority: FixtureSourceAuthority,
    workKey: string,
  ) {
    const root = await inventory(tx, authority.member.identity.recordId);
    if (
      !root ||
      root.erasing ||
      root.current.workKey !== workKey ||
      !same(root.current.applicability, authority.member)
    ) {
      refuse('source_slot_changed');
    }
    return root;
  }

  return {
    ingestion,
    authorityRef,
    inventoryRef,
    readEvidence,
    current,
    requireCurrent,
    inventory,
    requireBinding,
    admit,
    addProof,
    proofKey,
    activeSlot,
  };
}
