import { sourceErrorCodeSchema } from '@job-scout/core';
import { z } from 'zod';

export const sourceErrorSchema = z.object({
  kind: sourceErrorCodeSchema,
});

export type SourceErrorCode = z.infer<typeof sourceErrorSchema>['kind'];
