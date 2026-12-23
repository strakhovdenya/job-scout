import type { Firestore } from '@google-cloud/firestore';
import {
  hashIngestionJson,
  rankingDecisionsAnalysisIdentitySchema,
  rankingDecisionsRequestSchema,
  rankingDecisionsResultSchema,
  rankingDecisionsSpanMapSchema,
  rankingDecisionsVersion,
  readSpans,
  sourceRankingMemberSchema,
  storeSpans,
  type RankingDecisionsIdentity,
  type RankingDecisionsRequest,
  type RankingDecisionsResult,
  type RankingDecisionsSpanMap,
  type SourceRankingMember,
} from '@job-scout/core';
import type { ScreeningTarget } from './contracts.ts';
import { screeningStoreIds } from './repository.ts';

export interface DirectRankRecord {
  readonly datasetId: string;
  readonly recordId: string;
  readonly applicability: SourceRankingMember;
  readonly identity: RankingDecisionsIdentity;
  readonly rankingInputText: string;
  readonly spanMap: RankingDecisionsSpanMap;
  readonly request: RankingDecisionsRequest;
  readonly accepted: RankingDecisionsResult;
  readonly updatedAtMs: number;
}

export interface DirectDailyUsage {
  readonly requests: number;
  readonly tokens: number;
}

export interface DirectRankStore {
  acquireJobLock(input: {
    readonly scopeId: string;
    readonly ownerToken: string;
    readonly nowMs: number;
    readonly ttlMs: number;
  }): Promise<boolean>;
  releaseJobLock(input: {
    readonly scopeId: string;
    readonly ownerToken: string;
  }): Promise<void>;
  readRank(input: {
    readonly datasetId: string;
    readonly recordId: string;
  }): Promise<DirectRankRecord | null>;
  saveRank(record: DirectRankRecord): Promise<void>;
  readDailyUsage(input: {
    readonly scopeId: string;
    readonly dayKey: string;
  }): Promise<DirectDailyUsage>;
  recordDailyUsage(input: {
    readonly scopeId: string;
    readonly dayKey: string;
    readonly requests: number;
    readonly tokens: number;
    readonly nowMs: number;
  }): Promise<DirectDailyUsage>;
}

export function directRankDocId(
  namespace: string,
  datasetId: string,
  recordId: string,
): string {
  return hashIngestionJson([namespace, 'direct-rank', datasetId, recordId]);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function nonEmptyString(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null;
}

function nonNegativeInt(value: unknown): number | null {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
    ? value
    : null;
}

function parseDirectRank(data: unknown): DirectRankRecord | null {
  if (!isRecord(data)) {
    return null;
  }
  if (data.schemaVersion !== rankingDecisionsVersion) {
    return null;
  }
  const datasetId = nonEmptyString(data.datasetId);
  const recordId = nonEmptyString(data.recordId);
  const rankingInputText = nonEmptyString(data.rankingInputText);
  const updatedAtMs = nonNegativeInt(data.updatedAtMs);
  if (!datasetId || !recordId || !rankingInputText || updatedAtMs === null) {
    return null;
  }
  const applicability = sourceRankingMemberSchema.safeParse(data.applicability);
  const identity = rankingDecisionsAnalysisIdentitySchema.safeParse(
    data.identity,
  );
  const request = rankingDecisionsRequestSchema.safeParse(data.request);
  const accepted = rankingDecisionsResultSchema.safeParse(data.accepted);
  let storedSpans: { segment: number; start: number; end: number }[] | null =
    null;
  if (Array.isArray(data.sentenceSpans)) {
    const parsedSpans: { segment: number; start: number; end: number }[] = [];
    for (const entry of data.sentenceSpans) {
      if (!isRecord(entry)) {
        continue;
      }
      const segment = nonNegativeInt(entry.segment);
      const start = nonNegativeInt(entry.start);
      const end = nonNegativeInt(entry.end);
      if (segment !== null && start !== null && end !== null) {
        parsedSpans.push({ segment, start, end });
      }
    }
    if (parsedSpans.length === data.sentenceSpans.length) {
      storedSpans = parsedSpans;
    }
  }
  const spanMap = rankingDecisionsSpanMapSchema.safeParse(
    storedSpans !== null
      ? readSpans({ sentenceSpans: storedSpans })
      : data.spanMap,
  );
  if (
    !applicability.success ||
    !identity.success ||
    !request.success ||
    !accepted.success ||
    !spanMap.success
  ) {
    return null;
  }
  return {
    datasetId,
    recordId,
    applicability: applicability.data,
    identity: identity.data,
    rankingInputText,
    spanMap: spanMap.data,
    request: request.data,
    accepted: accepted.data,
    updatedAtMs,
  };
}

function parseJobLock(
  data: unknown,
): { ownerToken: string; expiresAtMs: number } | null {
  if (!isRecord(data)) {
    return null;
  }
  const ownerToken = nonEmptyString(data.ownerToken);
  const expiresAtMs = nonNegativeInt(data.expiresAtMs);
  if (!ownerToken || expiresAtMs === null) {
    return null;
  }
  return { ownerToken, expiresAtMs };
}

function parseDailyUsage(data: unknown): DirectDailyUsage | null {
  if (!isRecord(data)) {
    return null;
  }
  const requests = nonNegativeInt(data.requests);
  const tokens = nonNegativeInt(data.tokens);
  if (requests === null || tokens === null) {
    return null;
  }
  return { requests, tokens };
}

export function createDirectRankStoreForTarget(
  db: Firestore,
  target: ScreeningTarget,
): DirectRankStore {
  const { namespace } = screeningStoreIds(target);
  return createDirectRankStore(db, namespace);
}

export function createDirectRankStore(
  db: Firestore,
  namespace: string,
): DirectRankStore {
  const ranks = db.collection('screeningDirectRanks');
  const locks = db.collection('screeningJobLocks');
  const quotas = db.collection('screeningDailyQuota');

  const lockRef = (scopeId: string) =>
    locks.doc(hashIngestionJson([namespace, 'job-lock', scopeId]));
  const quotaRef = (scopeId: string, dayKey: string) =>
    quotas.doc(hashIngestionJson([namespace, 'daily-quota', scopeId, dayKey]));

  return {
    async acquireJobLock({ scopeId, ownerToken, nowMs, ttlMs }) {
      const ref = lockRef(scopeId);
      return db.runTransaction(async (tx) => {
        const snap = await tx.get(ref);
        if (snap.exists) {
          const parsed = parseJobLock(snap.data());
          if (
            parsed &&
            parsed.ownerToken !== ownerToken &&
            parsed.expiresAtMs > nowMs
          ) {
            return false;
          }
        }
        tx.set(ref, {
          ownerToken,
          acquiredAtMs: nowMs,
          expiresAtMs: nowMs + Math.max(1_000, Math.floor(ttlMs)),
        });
        return true;
      });
    },

    async releaseJobLock({ scopeId, ownerToken }) {
      const ref = lockRef(scopeId);
      await db.runTransaction(async (tx) => {
        const snap = await tx.get(ref);
        if (!snap.exists) {
          return;
        }
        const parsed = parseJobLock(snap.data());
        if (parsed?.ownerToken === ownerToken) {
          tx.delete(ref);
        }
      });
    },

    async readRank({ datasetId, recordId }) {
      const snap = await ranks
        .doc(directRankDocId(namespace, datasetId, recordId))
        .get();
      if (!snap.exists) {
        return null;
      }
      return parseDirectRank(snap.data());
    },

    async saveRank(record) {
      const id = directRankDocId(namespace, record.datasetId, record.recordId);
      await ranks.doc(id).set({
        schemaVersion: rankingDecisionsVersion,
        datasetId: record.datasetId,
        recordId: record.recordId,
        applicability: record.applicability,
        identity: record.identity,
        rankingInputText: record.rankingInputText,
        sentenceSpans: storeSpans(record.spanMap),
        request: record.request,
        accepted: record.accepted,
        updatedAtMs: record.updatedAtMs,
      });
    },

    async readDailyUsage({ scopeId, dayKey }) {
      const snap = await quotaRef(scopeId, dayKey).get();
      if (!snap.exists) {
        return { requests: 0, tokens: 0 };
      }
      return parseDailyUsage(snap.data()) ?? { requests: 0, tokens: 0 };
    },

    async recordDailyUsage({ scopeId, dayKey, requests, tokens, nowMs }) {
      const ref = quotaRef(scopeId, dayKey);
      return db.runTransaction(async (tx) => {
        const snap = await tx.get(ref);
        const prior = snap.exists ? parseDailyUsage(snap.data()) : null;
        const nextRequests =
          (prior?.requests ?? 0) + Math.max(0, Math.floor(requests));
        const nextTokens =
          (prior?.tokens ?? 0) + Math.max(0, Math.floor(tokens));
        tx.set(ref, {
          scopeId,
          dayKey,
          requests: nextRequests,
          tokens: nextTokens,
          updatedAtMs: nowMs,
        });
        return { requests: nextRequests, tokens: nextTokens };
      });
    },
  };
}
