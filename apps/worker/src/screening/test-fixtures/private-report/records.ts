import {
  deriveRecordId,
  deriveDedupFingerprint,
  deriveDuplicateKey,
  hashIngestionJson,
  ingestedVacancySchema,
  projectSignificantContent,
  rankingDecisionsResultSchema,
  type IngestedVacancy,
} from '@job-scout/core';
import type { ReportEntry } from '../../private-report.ts';
import { unchecked } from '../source-ranking/records.ts';

export function reportVacancy(
  id: string,
  title: string,
  source: IngestedVacancy['identity']['source'] = 'jobicy',
) {
  const base = unchecked(id);
  const externalId =
    source === 'jobicy'
      ? id
      : 'https://himalayas.app/companies/example/jobs/report-' + id;
  return withReportFacts({
    ...base,
    identity: {
      source,
      externalId,
      recordId: deriveRecordId(source, externalId),
    },
    origin: {
      ...base.origin,
      sourceName: source === 'jobicy' ? 'Jobicy' : 'Himalayas',
      listingUrl: 'https://listing.example.invalid/vacancies/' + id,
    },
    content: { ...base.content, title },
  });
}

export function withReportFacts(vacancy: IngestedVacancy) {
  const { identity, content } = vacancy;
  return ingestedVacancySchema.parse({
    ...vacancy,
    firstDedupKey: deriveDuplicateKey(content),
    firstDedupFingerprint: deriveDedupFingerprint({
      identity,
      content,
      revision: 1,
      review: null,
    }),
    contentHash: hashIngestionJson(projectSignificantContent(content)),
  });
}

export function reportEntry(
  vacancy: IngestedVacancy,
  rank: ReportEntry['rank'] = { kind: 'unranked', reason: 'not_ranked' },
): ReportEntry {
  return { vacancy, rank, display: 'permitted', confirmedProfileFacts: [] };
}

export function accepted(rawScore: number) {
  return rankingDecisionsResultSchema.parse({
    id: 'p1',
    rawScore,
    priority: rawScore * 20,
    technical: 'transfer',
    eligibility: 'uncertain',
    reason: 'eligibility_unknown',
    excerpt: { choice: 'insufficient' },
  });
}
