import type { DocumentSnapshot, Firestore } from '@google-cloud/firestore';
import {
  INBOX_DEFAULT_LIMIT,
  INBOX_MAX_LIMIT,
  deriveInboxVerdict,
  inboxSnapshotSchema,
  ingestedVacancySchema,
  rankingDecisionsAnalysisIdentitySchema,
  rankingDecisionsResultSchema,
  rankingDecisionsSpanMapSchema,
  rankingDecisionsVersion,
  readRankingDecisionsProjection,
  readSpans,
  sourceRankingMemberSchema,
  vacancyDecisionRecordSchema,
  workerRunSummarySchema,
  type InboxRemoteFromGermany,
  type InboxSnapshot,
  type InboxVacancyItem,
  type IngestedVacancy,
  type RankingDecisionsResult,
  type RankingDecisionsSpanMap,
  type VacancyDecision,
  type VacancyDecisionRecord,
  type WorkerRunSummary,
} from '@job-scout/core';
import { WORKER_COLLECTIONS } from './worker-store.ts';

const DIRECT_RANKS_COLLECTION = 'screeningDirectRanks';
const VACANCIES_COLLECTION = 'ingestionVacancies';
export const VACANCY_DECISIONS_COLLECTION = 'vacancyDecisions';
const LATEST_RUN_QUERY_LIMIT = 5;
const DIRECT_RANK_SCAN_LIMIT = 1_000;

function verdictSortRank(verdict: InboxVacancyItem['verdict']): 0 | 1 | 2 {
  if (verdict === 'worth_exploring') {
    return 0;
  }
  if (verdict === 'maybe') {
    return 1;
  }
  return 2;
}

/**
 * Persists a single vacancy decision document keyed by `recordId`.
 * Validates the input with Zod before writing to Firestore.
 */
export async function saveVacancyDecision(
  db: Firestore,
  input: VacancyDecisionRecord,
): Promise<VacancyDecisionRecord> {
  const record = vacancyDecisionRecordSchema.parse(input);
  await db
    .collection(VACANCY_DECISIONS_COLLECTION)
    .doc(record.recordId)
    .set(record);
  return record;
}

export interface ReadInboxSnapshotOptions {
  readonly limit?: number;
}

interface ParsedDirectRank {
  readonly datasetId: string;
  readonly recordId: string;
  readonly rankingInputText: string;
  readonly spanMap: RankingDecisionsSpanMap;
  readonly accepted: RankingDecisionsResult;
  readonly updatedAtMs: number;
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

function clampInboxLimit(requested: number | undefined): number {
  if (requested === undefined || !Number.isFinite(requested)) {
    return INBOX_DEFAULT_LIMIT;
  }
  const truncated = Math.trunc(requested);
  if (truncated < 1) {
    return 1;
  }
  if (truncated > INBOX_MAX_LIMIT) {
    return INBOX_MAX_LIMIT;
  }
  return truncated;
}

function safeHttpUrl(candidate: string | null | undefined): string | null {
  if (candidate === null || candidate === undefined || candidate.length === 0) {
    return null;
  }
  try {
    const parsed = new URL(candidate);
    if (parsed.protocol === 'https:' || parsed.protocol === 'http:') {
      return parsed.toString();
    }
    return null;
  } catch {
    return null;
  }
}

function parseDirectRank(data: unknown): ParsedDirectRank | null {
  if (!isRecord(data) || data.schemaVersion !== rankingDecisionsVersion) {
    return null;
  }
  const datasetId = nonEmptyString(data.datasetId);
  const recordId = nonEmptyString(data.recordId);
  const rankingInputText = nonEmptyString(data.rankingInputText);
  const updatedAtMs = nonNegativeInt(data.updatedAtMs);
  if (
    datasetId === null ||
    recordId === null ||
    rankingInputText === null ||
    updatedAtMs === null
  ) {
    return null;
  }

  const applicability = sourceRankingMemberSchema.safeParse(data.applicability);
  const identity = rankingDecisionsAnalysisIdentitySchema.safeParse(
    data.identity,
  );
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
    !accepted.success ||
    !spanMap.success
  ) {
    return null;
  }

  return {
    datasetId,
    recordId,
    rankingInputText,
    spanMap: spanMap.data,
    accepted: accepted.data,
    updatedAtMs,
  };
}

function parseStoredVacancy(
  snapshot: DocumentSnapshot,
): IngestedVacancy | null {
  const raw = snapshot.data();
  if (!isRecord(raw)) {
    return null;
  }
  const { source: _source, dedupKey: _dedupKey, ...body } = raw;
  const parsed = ingestedVacancySchema.safeParse(body);
  if (!parsed.success || snapshot.id !== parsed.data.identity.recordId) {
    return null;
  }
  return parsed.data;
}

function deriveRemoteFromGermany(
  vacancy: IngestedVacancy,
  accepted: RankingDecisionsResult,
): InboxRemoteFromGermany {
  const workLocation = vacancy.content.workLocation;
  if (workLocation.kind === 'worldwide') {
    return 'allowed';
  }
  if (workLocation.kind === 'countries') {
    if (workLocation.values.includes('DE')) {
      return 'allowed';
    }
    if (workLocation.values.length > 0) {
      return 'not_allowed';
    }
  }
  if (accepted.eligibility === 'conflict') {
    return 'not_allowed';
  }
  return 'unknown';
}

function extractSourceQuotes(rank: ParsedDirectRank): readonly string[] {
  const { excerpt } = rank.accepted;
  if (excerpt.choice === 'insufficient' || !('span' in excerpt)) {
    return [];
  }
  const segments = readRankingDecisionsProjection(
    rank.rankingInputText,
    rank.spanMap,
  );
  if (segments === null) {
    return [];
  }
  const [segmentIndex, start, end] = excerpt.span;
  const segmentText = segments[segmentIndex]?.text;
  if (segmentText === undefined) {
    return [];
  }
  const quote = segmentText.slice(start, end).trim();
  return quote.length > 0 ? [quote] : [];
}

function describeTechnicalFit(
  technical: RankingDecisionsResult['technical'],
): string {
  if (technical === 'direct') {
    return 'Direct technical alignment with candidate profile.';
  }
  if (technical === 'transfer') {
    return 'Transferable technical background for this role.';
  }
  return 'Technical scope appears unrelated to candidate profile.';
}

function describeEligibility(
  eligibility: RankingDecisionsResult['eligibility'],
): string {
  if (eligibility === 'no_conflict') {
    return 'No explicit eligibility conflict detected.';
  }
  if (eligibility === 'conflict') {
    return 'Explicit eligibility conflict detected.';
  }
  return 'Eligibility from Germany is not clearly stated.';
}

function buildBlockers(accepted: RankingDecisionsResult): readonly string[] {
  const blockers: string[] = [];
  if (
    accepted.eligibility === 'conflict' ||
    accepted.reason === 'hard_conflict'
  ) {
    blockers.push('Explicit eligibility or residency conflict detected.');
  }
  if (
    accepted.technical === 'unrelated' ||
    accepted.reason === 'outside_scope'
  ) {
    blockers.push('Role technical scope falls outside target profile.');
  }
  if (accepted.reason === 'experience_gap') {
    blockers.push('Screening flagged a notable experience gap.');
  }
  return blockers;
}

function buildUncertainties(
  accepted: RankingDecisionsResult,
  remoteFromGermany: InboxRemoteFromGermany,
  statedLanguages: string | null,
): readonly string[] {
  const uncertainties: string[] = [];
  if (
    accepted.eligibility === 'uncertain' ||
    accepted.reason === 'eligibility_unknown'
  ) {
    uncertainties.push(
      'Eligibility to work remotely from Germany requires manual verification.',
    );
  } else if (remoteFromGermany === 'unknown') {
    uncertainties.push('Remote eligibility from Germany is not stated.');
  }
  if (statedLanguages === null) {
    uncertainties.push('Required languages are not stated in the posting.');
  }
  if (accepted.excerpt.choice === 'insufficient') {
    uncertainties.push(
      'No single verbatim sentence quote was extracted for this screening.',
    );
  }
  return uncertainties;
}

function buildInboxItem(
  vacancy: IngestedVacancy,
  rank: ParsedDirectRank,
  decision: VacancyDecision,
): InboxVacancyItem {
  const { content, identity, origin } = vacancy;
  const remoteFromGermany = deriveRemoteFromGermany(vacancy, rank.accepted);
  const statedLanguages =
    content.requiredLanguages.kind === 'stated'
      ? content.requiredLanguages.text
      : null;
  const externalUrl = safeHttpUrl(
    content.application.destination?.url ?? origin.listingUrl,
  );
  const descriptionText =
    content.description.text ?? content.description.original ?? null;
  const modelInterpretation = `${describeTechnicalFit(rank.accepted.technical)} ${describeEligibility(rank.accepted.eligibility)} (Reason: ${rank.accepted.reason}).`;

  return {
    recordId: identity.recordId,
    datasetId: rank.datasetId,
    source: identity.source,
    sourceName: origin.sourceName,
    title: content.title,
    employerName: content.employerName,
    employerLocation: content.locationText,
    remoteFromGermany,
    statedLanguages,
    employmentTypes: content.employmentTypes ?? [],
    seniority: content.seniority ?? [],
    publishedAt: vacancy.publishedAt,
    observedAt: vacancy.observedAt,
    externalUrl,
    descriptionText,
    verdict: deriveInboxVerdict(rank.accepted),
    decision,
    technicalFit: rank.accepted.technical,
    eligibilityAssessment: rank.accepted.eligibility,
    reasonCode: rank.accepted.reason,
    modelInterpretation,
    blockers: buildBlockers(rank.accepted),
    uncertainties: buildUncertainties(
      rank.accepted,
      remoteFromGermany,
      statedLanguages,
    ),
    sourceQuotes: extractSourceQuotes(rank),
    rankedAtMs: rank.updatedAtMs,
  };
}

async function readLatestWorkerRun(db: Firestore): Promise<{
  readonly latestRun: WorkerRunSummary | null;
  readonly malformedCount: number;
}> {
  const runSnapshot = await db
    .collection(WORKER_COLLECTIONS.runs)
    .orderBy('startedAt', 'desc')
    .limit(LATEST_RUN_QUERY_LIMIT)
    .get();

  let malformedCount = 0;
  for (const doc of runSnapshot.docs) {
    const parsed = workerRunSummarySchema.safeParse(doc.data());
    if (parsed.success) {
      return { latestRun: parsed.data, malformedCount };
    }
    malformedCount += 1;
  }

  return { latestRun: null, malformedCount };
}

/**
 * Reads the latest worker run summary and joins active ingested vacancies with
 * ADR-008 direct screening ranks using only single-field bounded queries
 * (zero composite Firestore indexes).
 */
export async function readInboxSnapshot(
  db: Firestore,
  options?: ReadInboxSnapshotOptions,
): Promise<InboxSnapshot> {
  const limit = clampInboxLimit(options?.limit);
  let skippedOrphanCount = 0;
  let skippedMalformedCount = 0;

  const { latestRun, malformedCount: malformedRunCount } =
    await readLatestWorkerRun(db);
  skippedMalformedCount += malformedRunCount;

  const scanLimit = Math.max(limit, DIRECT_RANK_SCAN_LIMIT);
  const rankSnapshot = await db
    .collection(DIRECT_RANKS_COLLECTION)
    .orderBy('updatedAtMs', 'desc')
    .limit(scanLimit + 1)
    .get();

  const scanTruncated = rankSnapshot.docs.length > scanLimit;
  const scannedRankDocs = rankSnapshot.docs.slice(0, scanLimit);

  const validRanks: ParsedDirectRank[] = [];
  for (const doc of scannedRankDocs) {
    const parsed = parseDirectRank(doc.data());
    if (parsed === null) {
      skippedMalformedCount += 1;
      continue;
    }
    validRanks.push(parsed);
  }

  validRanks.sort((left, right) => {
    const verdictDelta =
      verdictSortRank(deriveInboxVerdict(left.accepted)) -
      verdictSortRank(deriveInboxVerdict(right.accepted));
    if (verdictDelta !== 0) {
      return verdictDelta;
    }
    if (right.updatedAtMs !== left.updatedAtMs) {
      return right.updatedAtMs - left.updatedAtMs;
    }
    return left.recordId.localeCompare(right.recordId);
  });

  const truncated = scanTruncated || validRanks.length > limit;
  const selectedRanks = validRanks.slice(0, limit);
  const uniqueRecordIds = new Set(selectedRanks.map((rank) => rank.recordId));

  const vacanciesById = new Map<string, IngestedVacancy>();
  const decisionsById = new Map<string, VacancyDecision>();
  const malformedVacancyIds = new Set<string>();
  if (uniqueRecordIds.size > 0) {
    const recordIds = [...uniqueRecordIds];
    const vacancyRefs = recordIds.map((recordId) =>
      db.collection(VACANCIES_COLLECTION).doc(recordId),
    );
    const decisionRefs = recordIds.map((recordId) =>
      db.collection(VACANCY_DECISIONS_COLLECTION).doc(recordId),
    );
    const [vacancySnapshots, decisionSnapshots] = await Promise.all([
      db.getAll(...vacancyRefs),
      db.getAll(...decisionRefs),
    ]);
    for (const snapshot of vacancySnapshots) {
      if (!snapshot.exists) {
        continue;
      }
      const parsed = parseStoredVacancy(snapshot);
      if (parsed === null) {
        malformedVacancyIds.add(snapshot.id);
        continue;
      }
      vacanciesById.set(snapshot.id, parsed);
    }
    for (const snapshot of decisionSnapshots) {
      if (!snapshot.exists) {
        continue;
      }
      const parsed = vacancyDecisionRecordSchema.safeParse(snapshot.data());
      if (!parsed.success || snapshot.id !== parsed.data.recordId) {
        skippedMalformedCount += 1;
        continue;
      }
      decisionsById.set(snapshot.id, parsed.data.decision);
    }
  }

  const items: InboxVacancyItem[] = [];
  for (const rank of selectedRanks) {
    if (malformedVacancyIds.has(rank.recordId)) {
      skippedMalformedCount += 1;
      continue;
    }
    const vacancy = vacanciesById.get(rank.recordId);
    if (vacancy === undefined) {
      skippedOrphanCount += 1;
      continue;
    }
    const decision = decisionsById.get(rank.recordId) ?? 'new';
    items.push(buildInboxItem(vacancy, rank, decision));
  }

  return inboxSnapshotSchema.parse({
    latestRun,
    items,
    limit,
    truncated,
    skippedOrphanCount,
    skippedMalformedCount,
  });
}
