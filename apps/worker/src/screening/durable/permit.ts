import { createPublicKey, verify } from 'node:crypto';
import { canonicalIngestionJson } from '@job-scout/core';

export function verifiesEvaluationPermit(
  manifest: { readonly signature: string },
  authorityPem: string,
): boolean {
  const { signature, ...payload } = manifest;
  const bytes = Buffer.from(signature, 'base64url');
  if (
    bytes.length !== 64 ||
    bytes.toString('base64url') !== signature ||
    !authorityPem.startsWith('-----BEGIN PUBLIC KEY-----')
  ) {
    return false;
  }
  try {
    const key = createPublicKey(authorityPem);
    return (
      key.asymmetricKeyType === 'ed25519' &&
      verify(
        null,
        Buffer.from(
          canonicalIngestionJson([
            'jobscout-groq-synthetic-permit-v1',
            payload,
          ]),
        ),
        key,
        bytes,
      )
    );
  } catch {
    return false;
  }
}
