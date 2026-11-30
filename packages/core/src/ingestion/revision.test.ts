import { createHash } from 'node:crypto';
import { expect, it } from 'vitest';
import {
  deriveDedupFingerprint,
  deriveDuplicateKey,
  noveltyEvidenceSchema,
  projectDuplicateInputs,
  type DuplicateInputRecord,
  type DuplicateReviewInput,
} from '../index.ts';

const golden = {
  lookup: {
    json: '["café signals gmbh",["platform","c++","reliability"]]',
    sha256: 'a88dd811ad80089920cf8e7d74435b23888c9cb2d27b039bc74ac9b39e720d8f',
  },
  duplicate: {
    json: '["v1","jobicy",["café signals gmbh",["platform","c++","reliability"]],"signals-fixture",["full_as_supplied",["Design reliable systems. Privacy Notice: synthetic only."]],["employer_ats","https://apply.example/jobs/17?team=platform#details"],["unknown"],["countries",["DE","PL"]],["offsets",[1,2]],["unknown"],["unknown"],["Full-time","Part-time"],[],null]',
    sha256: 'a162a48512ea3ce26a91988d363c100cd85270f07ee219bcd7f3cfa0af8d715f',
  },
  significant: {
    json: '["content-v1","Platform (C++) / Reliability","Café Signals GmbH","signals-fixture",["full_as_supplied","Design reliable systems. Privacy Notice: synthetic only."],null,["countries",["DE","PL"]],["offsets",[1,2]],["unknown"],["unknown"],["unknown"],["unknown"],["Full-time","Part-time"],[],[["employer_ats","https://apply.example/jobs/17?team=platform#details"],null,null]]',
    sha256: 'ea574d958c7dc93f64ad13639d95fbb5cf8de31a6537b48bbe09f8d20528a933',
  },
  paragraph: {
    json: '["v1","jobicy",["café signals gmbh",["platform","c++","reliability"]],"signals-fixture",["full_as_supplied",["Design reliable systems.","Privacy Notice: synthetic only."]],["employer_ats","https://apply.example/jobs/17?team=platform#details"],["unknown"],["countries",["DE","PL"]],["offsets",[1,2]],["unknown"],["unknown"],["Full-time","Part-time"],[],null]',
    sha256: '9e0158c832398d0d88f197b507b4b9208f4047f222f6dcf615b7804878a781dd',
  },
  significantEdit: {
    json: '["content-v1","Platform (C++) / Reliability","Café Signals GmbH","signals-fixture",["full_as_supplied","Build fault-tolerant services."],null,["countries",["DE","PL"]],["offsets",[1,2]],["unknown"],["unknown"],["unknown"],["unknown"],["Full-time","Part-time"],[],[["employer_ats","https://apply.example/jobs/17?team=platform#details"],null,null]]',
    sha256: '57aab5722b5c7b74767c4d0b696e6d0b4360891fa3ba856c1b3902beaa1ecf2e',
  },
  duplicateEdit: {
    json: '["v1","jobicy",["café signals gmbh",["platform","c++","reliability"]],"signals-fixture",["full_as_supplied",["Build fault-tolerant services."]],["employer_ats","https://apply.example/jobs/17?team=platform#details"],["unknown"],["countries",["DE","PL"]],["offsets",[1,2]],["unknown"],["unknown"],["Full-time","Part-time"],[],null]',
    sha256: 'eac379c2a68dbf0613f4542b71e7d412ea86d05ca4615d9b5f2ccae84c040a6e',
  },
  receipt: {
    json: '["ingestion-step-v1","3173e788-c529-4027-84c6-b3957b8651fb",0,"530735e9-e0ef-48b9-907a-80ae8bca07c4","68c4036e-0db4-4c8d-8fba-cd93a30ec447","jobicy",1,"commit_attempt_receipt",[["feed",0,1],["failed","transport",503,17,"2026-11-30T10:00:06.000Z"]]]',
    sha256: '93a551866b7eb65efd92c5cddd278346ba53f0bb939a58d27adf36048d7d91b1',
  },
};

it('reproduces the independent UTF-8 golden digests', () => {
  for (const { json, sha256 } of Object.values(golden)) {
    expect(createHash('sha256').update(json, 'utf8').digest('hex')).toBe(
      sha256,
    );
  }
});

const record: DuplicateInputRecord = {
  identity: {
    source: 'jobicy',
    externalId: '17',
    recordId:
      '8b2b4bef9af2e2c2b0551607ae7a10ad8a8c676adae1d7313799ebdf142f0606',
  },
  content: {
    title: 'Platform (C++) / Reliability',
    employerName: 'Café Signals GmbH',
    sourceEmployerKey: 'signals-fixture',
    description: {
      coverage: 'full_as_supplied',
      format: 'html',
      original:
        '<p>Design reliable systems. Privacy Notice: synthetic only.</p>',
      text: 'Design reliable systems. Privacy Notice: synthetic only.',
    },
    locationText: null,
    workLocation: { kind: 'countries', values: ['PL', 'DE'] },
    timezones: { kind: 'offsets', hours: [2, 1] },
    employerCountry: { kind: 'unknown' },
    postingLanguage: { kind: 'unknown' },
    requiredLanguages: { kind: 'unknown' },
    contractualEligibility: { kind: 'unknown' },
    employmentTypes: ['Part-time', 'Full-time'],
    seniority: [],
    application: {
      destination: {
        kind: 'employer_ats',
        url: 'https://apply.example/jobs/17?team=platform#details',
      },
      applicationEmail: null,
      generalContactEmail: null,
    },
  },
  revision: 1,
  review: null,
};

it('retains first fingerprint while paragraph-only comparison inputs change', () => {
  const firstFingerprint = deriveDedupFingerprint(record);
  const edited: DuplicateInputRecord = {
    ...record,
    content: {
      ...record.content,
      description: {
        coverage: 'full_as_supplied',
        format: 'html',
        original:
          '<p>Design reliable systems.</p><p>Privacy Notice: synthetic only.</p>',
        text: 'Design reliable systems.\n\nPrivacy Notice: synthetic only.',
      },
    },
  };

  expect(firstFingerprint).toBe(`v1:${golden.duplicate.sha256}`);
  expect(JSON.stringify(projectDuplicateInputs(record))).toBe(
    golden.duplicate.json,
  );
  expect(JSON.stringify(projectDuplicateInputs(edited))).toBe(
    golden.paragraph.json,
  );
  expect(deriveDedupFingerprint(edited)).toBe(`v1:${golden.paragraph.sha256}`);
  expect(deriveDuplicateKey(edited.content)).toBe(golden.lookup.sha256);
  expect(deriveDuplicateKey(record.content)).toBe(golden.lookup.sha256);
  expect(deriveDedupFingerprint(record)).toBe(firstFingerprint);
});

it('canonicalizes lookup punctuation, markup, NFC and whitespace', () => {
  const cosmetic: DuplicateInputRecord = {
    ...record,
    content: {
      ...record.content,
      employerName: 'CAFE\u0301   SIGNALS GmbH',
      title: 'Platform - C++ - Reliability',
      description: {
        coverage: 'full_as_supplied',
        format: 'text',
        original: 'Design  reliable systems. Privacy Notice: synthetic only.',
        text: 'Design  reliable systems. Privacy Notice: synthetic only.',
      },
    },
  };

  expect(projectDuplicateInputs(cosmetic)).toEqual(
    projectDuplicateInputs(record),
  );
  expect(deriveDedupFingerprint(cosmetic)).toBe(deriveDedupFingerprint(record));
  expect(deriveDuplicateKey(cosmetic.content)).toBe(
    deriveDuplicateKey(record.content),
  );
});

it('canonicalizes unordered restrictions and keeps an explicit empty list distinct from unknown', () => {
  const reordered: DuplicateInputRecord = {
    ...record,
    content: {
      ...record.content,
      workLocation: { kind: 'countries', values: ['DE', 'PL', 'DE'] },
      timezones: { kind: 'offsets', hours: [1, 2] },
      employmentTypes: ['Full-time', 'Part-time', 'Full-time'],
    },
  };
  const unknownSeniority: DuplicateInputRecord = {
    ...record,
    content: { ...record.content, seniority: null },
  };
  const first = deriveDedupFingerprint(record);

  expect(JSON.stringify(projectDuplicateInputs(reordered))).toBe(
    golden.duplicate.json,
  );
  expect(first).toBe(`v1:${golden.duplicate.sha256}`);
  expect(deriveDedupFingerprint(reordered)).toBe(first);
  expect(deriveDedupFingerprint(unknownSeniority)).not.toBe(first);
});

it('retains skill punctuation in the lookup key', () => {
  const first = deriveDuplicateKey(record.content);

  expect(first).toMatch(/^[a-f0-9]{64}$/u);
  expect(
    deriveDuplicateKey({
      ...record.content,
      title: 'Platform (C) / Reliability',
    }),
  ).not.toBe(first);
});

it('returns to the original comparison fingerprint when substantive text reverts', () => {
  const edited: DuplicateInputRecord = {
    ...record,
    revision: 2,
    content: {
      ...record.content,
      description: {
        coverage: 'full_as_supplied',
        format: 'text',
        original: 'Build fault-tolerant services.',
        text: 'Build fault-tolerant services.',
      },
    },
  };
  const reverted: DuplicateInputRecord = { ...record, revision: 3 };
  const first = deriveDedupFingerprint(record);

  expect(first).toBe(`v1:${golden.duplicate.sha256}`);
  expect(JSON.stringify(projectDuplicateInputs(edited))).toBe(
    golden.duplicateEdit.json,
  );
  expect(deriveDedupFingerprint(edited)).toBe(
    `v1:${golden.duplicateEdit.sha256}`,
  );
  expect(deriveDedupFingerprint(reverted)).toBe(first);
});

it('changes comparison when only the exact destination fragment changes', () => {
  const edited: DuplicateInputRecord = {
    ...record,
    content: {
      ...record.content,
      application: {
        ...record.content.application,
        destination: {
          kind: 'employer_ats',
          url: 'https://apply.example/jobs/17?team=platform#requirements',
        },
      },
    },
  };

  expect(deriveDedupFingerprint(edited)).not.toBe(
    deriveDedupFingerprint(record),
  );
});

it('changes comparison on evidenced current employer origin only', () => {
  const review: DuplicateReviewInput = {
    revision: 1,
    employerSegment: 'german',
    originBasis: 'based_in',
    employerEvidence: [
      {
        kind: 'employer_reference',
        fieldOrUrl: 'https://signals.example/about',
        quote: 'Based in Berlin',
        observedAt: '2026-11-30T10:00:00.000Z',
      },
    ],
  };
  const first = deriveDedupFingerprint(record);

  expect(deriveDedupFingerprint({ ...record, review })).not.toBe(first);
  expect(deriveDedupFingerprint({ ...record, revision: 2, review })).toBe(
    first,
  );
  expect(
    deriveDedupFingerprint({
      ...record,
      review: { ...review, employerEvidence: [] },
    }),
  ).toBe(first);
});

it.each([
  ['suspected', null, true],
  ['suspected', 'manual', false],
  ['confirmed_same', 'automated', true],
  ['confirmed_distinct', 'manual', true],
  ['confirmed_same', null, false],
  ['confirmed_distinct', undefined, false],
])('validates historical %s with method %s as %s', (state, method, valid) => {
  const peerId = 'f'.repeat(64);
  expect(
    noveltyEvidenceSchema.safeParse({
      pair: { peerId, state, method },
      bucketPending: false,
    }).success,
  ).toBe(valid);
});
