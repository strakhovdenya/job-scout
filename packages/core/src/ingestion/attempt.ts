import { z } from 'zod';

export const sourceKeySchema = z.custom<'jobicy' | 'himalayas'>(() => {
  throw new Error('T1a baseline placeholder: sourceKeySchema');
});
export type SourceKey = z.infer<typeof sourceKeySchema>;

export const attemptIdSchema = z.custom<{
  runId: string;
  source: SourceKey;
  phase: 'feed' | 'status';
  requestOrdinal: number;
  attemptNumber: 1 | 2;
}>(() => {
  throw new Error('T1a baseline placeholder: attemptIdSchema');
});
export type AttemptId = z.infer<typeof attemptIdSchema>;

export const attemptFailureSchema = z.custom<
  | 'invalid_target'
  | 'address_blocked'
  | 'admission_refused'
  | 'redirect'
  | 'transport'
  | 'timeout'
  | 'cancelled'
  | 'body_limit'
  | 'invalid_media_type'
  | 'invalid_encoding'
>(() => {
  throw new Error('T1a baseline placeholder: attemptFailureSchema');
});
export type AttemptFailure = z.infer<typeof attemptFailureSchema>;

export const attemptOutcomeSchema = z.custom<
  'not_dispatched' | 'json_body' | 'http_error' | 'failed'
>(() => {
  throw new Error('T1a baseline placeholder: attemptOutcomeSchema');
});
export type AttemptOutcome = z.infer<typeof attemptOutcomeSchema>;
