import type {
  CandidateProfileV1,
  IngestedVacancy,
  RankingDecisionsResult,
} from '@job-scout/core';
import type {
  PrivateReportSourceReader,
  SourceRankingAccess,
  SourceRankingRepository,
} from '@job-scout/firestore';

export interface ReportEntry {
  readonly vacancy: IngestedVacancy;
  readonly display: 'permitted' | 'held' | 'unavailable';
  readonly rank:
    | {
        readonly kind: 'new' | 'reused';
        readonly accepted: RankingDecisionsResult;
        readonly selectedExcerpt: string | null;
      }
    | {
        readonly kind: 'unranked';
        readonly reason: 'not_ranked' | 'stale_rank' | 'invalidated_rank';
      };
  readonly confirmedProfileFacts: readonly string[];
}

export type ReportView =
  | {
      readonly kind: 'complete';
      readonly generation: string;
      readonly entries: readonly ReportEntry[];
      readonly scope: string;
      readonly omitted: number;
    }
  | { readonly kind: 'unverified' | 'incomplete' };

export type ReportProjection =
  | {
      readonly kind: 'complete';
      readonly generation: string;
      readonly markdown: string;
      readonly byteLength: number;
    }
  | { readonly kind: 'unverified' | 'incomplete' };

export function projectPrivateReport(_input: {
  readonly view: ReportView;
  readonly runId: string;
  readonly createdAtMs: number;
}): ReportProjection {
  throw new Error('Issue #49 RED: private report projection is missing');
}

export function projectPrivateReportFromSource(
  _input: SourceRankingAccess & {
    readonly limit: number;
    readonly profile: CandidateProfileV1;
    readonly runId: string;
    readonly createdAtMs: number;
  },
  _source: PrivateReportSourceReader &
    Pick<SourceRankingRepository, 'readCurrentRank'>,
): Promise<ReportProjection> {
  throw new Error(
    'Issue #49 RED: source-backed private report projection is missing',
  );
}
