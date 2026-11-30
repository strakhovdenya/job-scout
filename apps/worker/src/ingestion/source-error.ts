import { attemptFailureSchema } from '@job-scout/core';
import { z } from 'zod';

export const sourceErrorSchema = z.object({
  kind: z.union([
    attemptFailureSchema,
    z.enum([
      'invalid_envelope',
      'over_delivery',
      'invalid_cursor',
      'cursor_rejected',
      'access_denied',
      'rate_limit',
      'provider_unavailable',
      'http_error',
      'item_cap',
      'attempt_cap',
      'byte_cap',
      'time_cap',
      'repeated_cursor',
      'repeated_page',
    ]),
  ]),
});

export type SourceErrorCode = z.infer<typeof sourceErrorSchema>['kind'];
