import type { RuntimeConfig, SourcePolicy } from '@job-scout/core';
import type { TransactionIo } from '@job-scout/firestore';
import type { SettingsFor } from '../ingestion/config.ts';
import type { HttpAttemptDeps } from '../ingestion/http.ts';
import type { DecisionsEffects } from '../screening/ranking-evaluation-contracts.ts';
import type { ReportPublicationEffects } from '../screening/private-report-publication.ts';

export interface ForegroundInput {
  readonly mode: string;
  readonly sessionId: string;
  readonly autoSessionId?: boolean;
  readonly datasetId: string;
  readonly target: RuntimeConfig;
  readonly settings: Omit<SettingsFor<'jobicy'>, 'policy'> & {
    readonly policy:
      | (Omit<SourcePolicy, 'ai'> & {
          readonly ai: SourcePolicy['ai'] | 'allowed';
        })
      | null;
  };
  readonly himalayasSettings?: Omit<SettingsFor<'himalayas'>, 'policy'> & {
    readonly policy:
      | (Omit<SourcePolicy, 'ai'> & {
          readonly ai: SourcePolicy['ai'] | 'allowed';
        })
      | null;
  };
  readonly profilePath: string;
  readonly store?: {
    readonly hubUrl: string;
    readonly storageRoot: string;
    readonly checkpointPath?: string;
  };
  readonly privateRoot: string;
  readonly collectionOnly?: boolean;
  readonly limits: {
    readonly elapsedMs: number;
    readonly finalizationMs: number;
    readonly records: number;
    readonly reportEntries: number;
    readonly reportBytes: number;
    readonly requests: number;
    readonly maxConcurrency?: number;
  };
  readonly activation?: {
    readonly ownerApproval: string;
    readonly sourcePermission: string;
    readonly providerTerms: string;
    readonly dataHandling: string;
    readonly quotaContinuity: string;
    readonly credentialReference: string;
    readonly himalayasSourcePermission?: string;
  };
}

export interface ForegroundEffects {
  readonly utcNow: () => number;
  readonly now: () => number;
  readonly wait: (ms: number) => Promise<void>;
  readonly signal: AbortSignal;
  readonly lookupSource: HttpAttemptDeps['lookup'];
  readonly dispatchSource: HttpAttemptDeps['dispatch'];
  readonly offlineTransport?: DecisionsEffects['offlineTransport'];
  readonly loadCredential: (reference: string) => Promise<string>;
  readonly readEvidence?: (reference: string) => Promise<unknown>;
  readonly inspectStore?: () => Promise<{
    readonly processId: string;
    readonly volumeId: string;
    readonly hubUrl: string;
    readonly storageRoot: string;
  }>;
  readonly screeningIo?: TransactionIo;
  readonly sendDecisions?: (request: {
    url: string;
    address: string;
    method: string;
    body: Uint8Array;
  }) => Promise<string>;
  readonly lookupDecisions?: HttpAttemptDeps['lookup'];
  readonly reportFiles?: Partial<
    Pick<
      ReportPublicationEffects,
      'writeStage' | 'commitNoReplace' | 'readPublished' | 'remove'
    >
  >;
}

export type ForegroundDiagnosticReasonCode =
  | 'ledger_mismatch'
  | 'storage_budget_exhausted'
  | 'command_deadline_exceeded'
  | 'quota_cooldown'
  | 'unsafe_input'
  | 'report_capacity_exceeded'
  | 'cleanup_unverified'
  | 'invalid_config';

export interface ForegroundDiagnostics {
  readonly reasonCode: ForegroundDiagnosticReasonCode;
  readonly ledgerRemaining?: number;
  readonly quotaRemaining?: number;
  readonly storageUsed?: number;
  readonly storageLimit?: number;
  readonly elapsedMs?: number;
  readonly deadlineMs?: number;
}

export interface ForegroundResult {
  readonly outcome:
    | 'complete'
    | 'deferred'
    | 'refused'
    | 'withheld'
    | 'interrupted'
    | 'close_uncertain';
  readonly publication: 'published' | 'reconciled' | 'withheld' | 'none';
  readonly progress?: 'current' | 'unavailable';
  readonly diagnostics?: ForegroundDiagnostics;
  readonly coverage: {
    readonly observed: number;
    readonly freshAvailable: number;
    readonly freshUnavailable: number;
    readonly newlyRanked: number;
    readonly reused: number;
    readonly unranked: number;
  };
}
