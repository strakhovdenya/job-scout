import { describe, expect, it } from 'vitest';
import {
  attemptFailureSchema,
  attemptIdSchema,
  attemptOutcomeSchema,
  sourceKeySchema,
} from '../index.ts';

const identity = {
  runId: '5ca1ab1e-30e5-4cc2-b356-00e3f07fd314',
  source: 'jobicy',
  phase: 'feed',
  requestOrdinal: 0,
  attemptNumber: 1,
};

describe('ingestion attempt exports', () => {
  it('validates source and attempt identity and documented outcome tags', () => {
    expect(sourceKeySchema.parse('jobicy')).toBe('jobicy');
    expect(sourceKeySchema.parse('himalayas')).toBe('himalayas');
    expect(attemptIdSchema.parse(identity)).toEqual(identity);
    const lastOrdinal = {
      ...identity,
      source: 'himalayas',
      phase: 'status',
      requestOrdinal: Number.MAX_SAFE_INTEGER,
      attemptNumber: 2,
    };
    expect(attemptIdSchema.parse(lastOrdinal)).toEqual(lastOrdinal);
    for (const tag of ['not_dispatched', 'json_body', 'http_error', 'failed']) {
      expect(attemptOutcomeSchema.parse(tag)).toBe(tag);
    }
    for (const tag of [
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
    ]) {
      expect(attemptFailureSchema.parse(tag)).toBe(tag);
    }
  });

  it('rejects a source outside the documented key set', () => {
    expect(sourceKeySchema.safeParse('example').success).toBe(false);
  });

  it('rejects an unknown attempt outcome tag', () => {
    expect(attemptOutcomeSchema.safeParse('success').success).toBe(false);
  });

  it('rejects a raw Node error code as an attempt failure tag', () => {
    expect(attemptFailureSchema.safeParse('ECONNRESET').success).toBe(false);
  });

  it.each([
    ['non-UUID run ID', { runId: 'not-a-uuid' }],
    ['unknown source', { source: 'example' }],
    ['unknown phase', { phase: 'preview' }],
    ['negative ordinal', { requestOrdinal: -1 }],
    ['fractional ordinal', { requestOrdinal: 0.5 }],
    ['unsafe ordinal', { requestOrdinal: Number.MAX_SAFE_INTEGER + 1 }],
    ['string ordinal', { requestOrdinal: '1' }],
    ['nonfinite ordinal', { requestOrdinal: Infinity }],
    ['attempt zero', { attemptNumber: 0 }],
    ['third attempt', { attemptNumber: 3 }],
    ['string attempt number', { attemptNumber: '1' }],
  ])('rejects an identity with %s', (_name, invalidField) => {
    expect(attemptIdSchema.safeParse({ ...identity, ...invalidField }).success).toBe(false);
  });
});
