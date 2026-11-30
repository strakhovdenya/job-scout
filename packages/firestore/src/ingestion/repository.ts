import type {
  DocumentReference,
  DocumentSnapshot,
  Firestore,
  Transaction,
} from '@google-cloud/firestore';
import type {
  AttemptId,
  AttemptReceipt,
  CommittedDelta,
  Count,
  ErrorClass,
  FetchedDelta,
  IngestionRun,
  Instant,
  RecordId,
  SourceHealth,
  SourceKey,
  StatusBatchId,
  StopCode,
  UUID,
  VacancyObservation,
  WorkOutcome,
} from '@job-scout/core';

export interface Fence {
  datasetId: UUID;
  generation: Count;
  token: UUID;
}
export type Lease = Fence & { expiresAt: Instant };
export interface Refused {
  ok: false;
  reason: StopCode;
}
export type Admission = { ok: true } | Refused;
export type LeaseResult = { ok: true; lease: Lease } | Refused;

export type StartRunResult =
  | { kind: 'started' | 'replayed'; run: IngestionRun }
  | { kind: 'refused'; reason: StopCode }
  | { kind: 'uncertain'; runId: UUID; reason: 'commit_uncertain' };

export interface TrackConclusion {
  outcome: WorkOutcome;
  errorClass: ErrorClass | null;
}
export interface SourceConclusion {
  source: SourceKey;
  collection: TrackConclusion;
  status: TrackConclusion;
  feedRemainder: 'known' | 'unknown';
  stopCodes: readonly StopCode[];
}
export interface RunConclusion {
  kind: 'finish' | 'cancel';
  sources: readonly SourceConclusion[];
}
export interface RunQuery {
  limit?: number;
  after?: string;
}
export interface Page<T> {
  items: readonly T[];
  next: string | null;
}

export type ReserveAttemptInput = {
  lease: Lease;
  runId: UUID;
  source: SourceKey;
  sequence: Count;
  requestOrdinal: Count;
  attemptNumber: 1 | 2;
  maxBodyBytes: number;
} & (
  | { phase: 'feed'; statusMemberCount: null }
  | { phase: 'status'; statusMemberCount: number }
);
export interface StatusBatchContext {
  lease: Lease;
  batchId: StatusBatchId;
  requestedRecordIds: readonly RecordId[];
}
export interface AttemptReserved {
  ok: true;
  attemptId: AttemptId;
  maxBodyBytes: number;
}
export type AttemptReservation = AttemptReserved | Refused;
export interface AttemptAdmissionInput {
  lease: Lease;
  attemptId: AttemptId;
  deadlineMs: number;
}
export interface CommitAttemptReceiptInput {
  lease: Lease;
  attemptId: AttemptId;
  sequence: Count;
  receipt: AttemptReceipt;
}

export interface CommitObservationsInput {
  lease: Lease;
  runId: UUID;
  source: SourceKey;
  sequence: Count;
  observations: readonly VacancyObservation[];
  fetchedDelta: FetchedDelta;
}
export interface ReceiptDelta {
  feedBytes: Count;
  statusBytes: Count;
  retryNotBefore: Instant | null;
}
export interface ObservationDelta {
  fetched: FetchedDelta;
  committed: CommittedDelta;
  capacityDeferredRecords: Count;
}
export type StepCommit<D> =
  | { kind: 'committed' | 'replayed'; delta: D }
  | { kind: 'refused'; reason: StopCode }
  | { kind: 'uncertain'; reason: 'commit_uncertain' };
export type AttemptReceiptCommit = StepCommit<ReceiptDelta>;
export type ObservationCommit = StepCommit<ObservationDelta>;
export interface ResumeCollectionInput {
  lease: Lease;
  source: SourceKey;
  policyRevision: string;
}

export interface IngestionRepository {
  acquireLease(token: UUID): Promise<LeaseResult>;
  releaseLease(lease: Lease): Promise<void>;
  startRun(lease: Lease, run: IngestionRun): Promise<StartRunResult>;
  checkAttemptAdmission(input: AttemptAdmissionInput): Promise<Admission>;
  reserveAttempt(
    input: ReserveAttemptInput,
    statusBatch?: StatusBatchContext,
  ): Promise<AttemptReservation>;
  commitAttemptReceipt(
    input: CommitAttemptReceiptInput,
  ): Promise<AttemptReceiptCommit>;
  commitObservations(
    input: CommitObservationsInput,
  ): Promise<ObservationCommit>;
  finishRun(
    lease: Lease,
    runId: UUID,
    result: RunConclusion,
  ): Promise<IngestionRun>;
  resumeCollection(input: ResumeCollectionInput): Promise<Admission>;
  readHealth(): Promise<readonly SourceHealth[]>;
  listRuns(query: RunQuery): Promise<Page<IngestionRun>>;
}

export interface OperationCost {
  reads: Count;
  writes: Count;
  deletes: Count;
}
export interface OperationHold {
  charge(cost: OperationCost): void;
  releaseUnused(): void;
}
export interface CommandResources {
  deadlineMs: number;
  tryReserve(
    bucket: 'work' | 'finalization',
    upperBound: OperationCost,
  ): OperationHold | null;
}
export interface IngestionClocks {
  now: () => Instant;
  elapsedMs: () => number;
  createDatasetId: () => UUID;
  command: CommandResources;
}

export interface TransactionIo {
  runTransaction<T>(
    maxAttempts: number,
    callback: (transaction: Transaction) => Promise<T>,
  ): Promise<T>;
  readStep(ref: DocumentReference): Promise<DocumentSnapshot>;
}

export class IngestionRepositoryError extends Error {
  readonly reason: StopCode;

  constructor(reason: StopCode) {
    super(reason);
    this.reason = reason;
  }
}

export class IngestionFinalizationUncertain extends Error {
  readonly runId: UUID;
  readonly reason = 'commit_uncertain';

  constructor(runId: UUID) {
    super('commit_uncertain');
    this.runId = runId;
  }
}

export function createIngestionRepository(
  _db: Firestore,
  _clocks: IngestionClocks,
  _transactionIo?: TransactionIo,
): IngestionRepository {
  throw new Error('createIngestionRepository is a test-session scaffold');
}
