import { z } from 'zod';

export const sourceKeySchema = z.enum([
  'jobicy',
  'himalayas',
  'greenhouse',
  'ashby',
  'lever',
]);
export type SourceKey = z.infer<typeof sourceKeySchema>;

export const attemptIdSchema = z.strictObject({
  runId: z.uuid(),
  source: sourceKeySchema,
  phase: z.enum(['feed', 'status']),
  requestOrdinal: z.int().nonnegative(),
  attemptNumber: z.literal([1, 2]),
});
export type AttemptId = z.infer<typeof attemptIdSchema>;

export const attemptFailureSchema = z.enum([
  'invalid_target',
  'address_blocked',
  'admission_refused',
  'redirect',
  'transport',
  'timeout',
  'cancelled',
  'body_limit',
  'invalid_media_type',
  'invalid_encoding',
]);
export type AttemptFailure = z.infer<typeof attemptFailureSchema>;

export const attemptOutcomeSchema = z.enum([
  'not_dispatched',
  'json_body',
  'http_error',
  'failed',
]);
export type AttemptOutcome = z.infer<typeof attemptOutcomeSchema>;
