import { z } from 'zod';
import type { RecordId } from './observation.ts';

export interface NoveltyEvidence {
  pair:
    | { peerId: RecordId; state: 'suspected'; method: null }
    | {
        peerId: RecordId;
        state: 'confirmed_same' | 'confirmed_distinct';
        method: 'automated' | 'manual';
      }
    | null;
  bucketPending: boolean;
}

const peerId = z.string().regex(/^[a-f0-9]{64}$/u);

export const noveltyEvidenceSchema = z.strictObject({
  pair: z
    .discriminatedUnion('state', [
      z.strictObject({
        peerId,
        state: z.literal('suspected'),
        method: z.null(),
      }),
      z.strictObject({
        peerId,
        state: z.literal(['confirmed_same', 'confirmed_distinct']),
        method: z.enum(['automated', 'manual']),
      }),
    ])
    .nullable(),
  bucketPending: z.boolean(),
});
