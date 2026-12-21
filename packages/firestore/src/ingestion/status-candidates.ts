import {
  FieldPath,
  type Query,
  type QuerySnapshot,
} from '@google-cloud/firestore';
import {
  hashIngestionJson,
  ingestionInstantSchema,
  sourceIdentitySchema,
  type SourceKey,
} from '@job-scout/core';
import { IngestionRepositoryError } from './contracts.ts';
import {
  MAX_RECORDS,
  parseStored,
  type ingestionDocuments,
} from './documents.ts';

export const STATUS_PAGE_SIZE = 100;

export async function scanStatusCandidates(
  docs: ReturnType<typeof ingestionDocuments>,
  source: SourceKey,
  read: (query: Query, limit: number) => Promise<QuerySnapshot>,
  includeEvidence = false,
) {
  const max = MAX_RECORDS[source];
  const fields = ['identity', 'lastStatusAttemptAt', 'firstSeenAt'];
  if (includeEvidence) {
    fields.push('availability', 'statusPendingReason');
  }
  const query = docs.vacancies
    .where('source', '==', source)
    .orderBy(FieldPath.documentId())
    .select(...fields);
  const candidates = [];
  let page = query;
  while (candidates.length <= max) {
    const limit = Math.min(STATUS_PAGE_SIZE, max + 1 - candidates.length);
    const result = await read(page, limit);
    for (const document of result.docs) {
      const identity = parseStored(
        sourceIdentitySchema,
        document.get('identity'),
      );
      if (identity.source !== source || identity.recordId !== document.id) {
        throw new IngestionRepositoryError('unusable_record');
      }
      candidates.push({
        identity,
        lastStatusAttemptAt: parseStored(
          ingestionInstantSchema.nullable(),
          document.get('lastStatusAttemptAt'),
        ),
        firstSeenAt: parseStored(
          ingestionInstantSchema,
          document.get('firstSeenAt'),
        ),
        evidence: includeEvidence
          ? statusEvidenceFingerprint(
              document.get('lastStatusAttemptAt'),
              document.get('availability'),
              document.get('statusPendingReason'),
            )
          : null,
      });
    }
    const last = result.docs.at(-1);
    if (result.size < limit || last === undefined) {
      return candidates;
    }
    page = query.startAfter(last.id);
  }
  throw new IngestionRepositoryError('unusable_record');
}

export function statusScanCost(source: SourceKey): number {
  return MAX_RECORDS[source] + 1;
}

export function statusEvidenceFingerprint(
  lastStatusAttemptAt: unknown,
  availability: unknown,
  statusPendingReason: unknown,
): string {
  return hashIngestionJson([
    lastStatusAttemptAt,
    availability,
    statusPendingReason,
  ]);
}
