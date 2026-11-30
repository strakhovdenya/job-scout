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

export const noveltyEvidenceSchema = z.custom<NoveltyEvidence>(() => {
  throw new Error('noveltyEvidenceSchema is a test-session scaffold');
});
