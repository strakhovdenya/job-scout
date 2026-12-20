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
  type FixtureSourceAuthority,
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
import {
  documentValue,
  refuse,
  type ScreeningTransaction,
} from './transactions.ts';

type Reader = Pick<ScreeningTransaction, 'get'>;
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
) {
  const ingestion = ingestionDocuments(db);
  const authorityRef = (id: string) =>
    db.collection('screeningSourceAuthority').doc(namespace + '-' + id);
  const inventoryRef = (id: string) =>
    db.collection('screeningSourceInventory').doc(namespace + '-' + id);

  async function readEvidence(
    tx: Reader,
    id: string,
    fingerprint: string | null,
  ) {
    const stored = documentValue(
      await tx.get(authorityRef(id)),
      fixtureSourceAuthorityRecordSchema,
    );
    return stored?.policyFingerprint === fingerprint ? stored.evidence : null;
  }

  async function readAuthority(tx: Reader, member: SourceRankingMember) {
    if (!sourceRankingMemberSchema.safeParse(member).success) {
      return null;
    }
    const id = member.identity.recordId;
    const control = readControl(await tx.get(ingestion.control));
    if (
      control?.datasetId !== datasetId ||
      control.cleanup.kind !== 'clear' ||
      member.datasetId !== datasetId
    ) {
      return null;
    }
    const vacancy = readVacancy(await tx.get(ingestion.vacancies.doc(id)));
    const source = readSource(
      await tx.get(ingestion.source('jobicy')),
      'jobicy',
    );
    if (
      !vacancy ||
      !source ||
      !same(sourceRankingMember(datasetId, vacancy), member)
    ) {
      return null;
    }
    const authority = await readEvidence(tx, id, source.lastPolicyFingerprint);
    return { vacancy, health: publicHealth(source), authority };
  }

  async function current(tx: Reader, member: SourceRankingMember, utc: number) {
    const record = await readAuthority(tx, member);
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
  ) {
    if (!fixtureSourceAuthoritySchema.safeParse(expected).success) {
      refuse('source_binding_mismatch');
    }
    const record = await current(tx, expected.member, utc);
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
  ) {
    requireBinding(identity, authority);
    const vacancy = await requireCurrent(tx, authority, utc);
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
