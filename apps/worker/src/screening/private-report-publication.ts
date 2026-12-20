import type { ReportProjection } from './private-report.ts';

export type ReportPublication =
  | {
      readonly kind: 'published';
      readonly path: string;
      readonly byteLength: number;
    }
  | {
      readonly kind: 'withheld';
      readonly reason:
        | 'authority'
        | 'incomplete'
        | 'privacy'
        | 'conflict'
        | 'readback'
        | 'cleanup'
        | 'capacity';
    };

export interface ReportPublicationEffects {
  readonly now: () => number;
  readonly verifyRoot: (root: string) => Promise<boolean>;
  readonly verifyCurrent: () => Promise<
    | {
        readonly kind: 'verified';
        readonly generation: string;
        readonly cleanupConfirmed: boolean;
        readonly purgeSessions: readonly string[];
      }
    | { readonly kind: 'unverified' }
  >;
  readonly writeStage: (path: string, bytes: Buffer) => Promise<void>;
  readonly commitNoReplace: (
    stagedPath: string,
    finalPath: string,
  ) => Promise<void>;
  readonly readPublished: (path: string) => Promise<Buffer>;
  readonly remove: (path: string) => Promise<void>;
}

export function publishPrivateReport(
  _input: {
    readonly root: string;
    readonly sessionId: string;
    readonly createdAtMs: number;
    readonly projection: ReportProjection;
    readonly limits: {
      readonly maxCount: number;
      readonly maxBytes: number;
      readonly maxAgeMs?: number;
    };
  },
  _effects: ReportPublicationEffects,
): Promise<ReportPublication> {
  throw new Error('Issue #49 RED: private report publication is missing');
}
