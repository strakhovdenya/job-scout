import { createHash } from 'node:crypto';
import { canonicalIngestionJson } from '@job-scout/core';
import { expect, it } from 'vitest';
import {
  buildScreeningRequestV2,
  prepareGroqScreeningAttempt,
  screeningInstructionVersionV2,
} from './index.ts';
import { accepted, groqBasis, groqProfile } from './test-fixtures/b1/basis.ts';

it('prepares an immutable provider capture for the exact delivered v2 basis', () => {
  const basis = groqBasis();
  const scripted = accepted(buildScreeningRequestV2(basis)).admission;
  const prepared = accepted(prepareGroqScreeningAttempt(basis, groqProfile));
  const { expectedCapture } = prepared;
  const canonical = canonicalIngestionJson(expectedCapture);

  expect(prepared.instructionVersion).toBe(screeningInstructionVersionV2);
  expect(expectedCapture).toMatchObject({
    model: 'openai/gpt-oss-20b',
    stream: false,
    contents: scripted.envelope.contents,
    config: {
      systemInstruction: scripted.envelope.config.systemInstruction,
      responseSchema: scripted.envelope.config.responseSchema,
    },
  });
  expect(Buffer.byteLength(canonical)).toBeLessThanOrEqual(48 * 1024);
  expect(prepared.captureSha256).toBe(
    createHash('sha256').update(canonical).digest('hex'),
  );
  expect(Object.isFrozen(prepared)).toBe(true);
  expect(Object.isFrozen(expectedCapture.config)).toBe(true);
  expect(Object.isFrozen(expectedCapture.contents[0]?.parts)).toBe(true);
  expect(prepared.request).toMatchObject({
    method: 'POST',
    origin: 'https://api.groq.com',
    path: '/openai/v1/chat/completions',
    model: groqProfile.model,
  });
  expect(prepared.request.bodyBytes).toBeLessThanOrEqual(64 * 1024);
  expect(prepared.charge.requests).toBe(1);
  expect(prepared.charge.completionTokens).toBeGreaterThanOrEqual(
    groqProfile.maxCompletionTokens,
  );
  expect(prepared.charge.combinedTokens).toBeGreaterThanOrEqual(
    prepared.charge.inputTokens + prepared.charge.completionTokens,
  );
});

it.each(['jobscout-scripted-v2', 'openai/gpt-oss-120b'])(
  'refuses a substituted model %s even with a valid scripted request',
  (model) => {
    const basis = groqBasis();
    expect(buildScreeningRequestV2(basis).kind).toBe('ok');
    expect(
      prepareGroqScreeningAttempt(basis, { ...groqProfile, model }).kind,
    ).toBe('unresolved');
  },
);

it('refuses a copied basis and nonpositive completion capacity', () => {
  const basis = groqBasis();
  expect(prepareGroqScreeningAttempt({ ...basis }, groqProfile).kind).toBe(
    'unresolved',
  );
  expect(
    prepareGroqScreeningAttempt(basis, {
      ...groqProfile,
      maxCompletionTokens: 0,
    }).kind,
  ).toBe('unresolved');
});
