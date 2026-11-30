import { z } from 'zod';

export const instantSchema = z.iso.datetime({ precision: 3 });

export const boundedUtf8 = (maxBytes: number) =>
  z
    .string()
    .max(maxBytes)
    .refine((value) => Buffer.byteLength(value) <= maxBytes);

export const nonblankText = (maxLength: number) =>
  z
    .string()
    .min(1)
    .max(maxLength)
    .refine((value) => /\S/u.test(value));

export const httpsUrlSchema = boundedUtf8(2_048).refine((value) => {
  const authority = /^https:\/\/([^/?#]+)/i.exec(value)?.[1];
  if (
    !authority ||
    authority.includes('@') ||
    /[\s\p{Cc}\\\u202a-\u202e\u2066-\u2069]/u.test(value)
  ) {
    return false;
  }
  const url = URL.parse(value);
  return (
    url?.protocol === 'https:' &&
    url.port === '' &&
    url.username === '' &&
    url.password === ''
  );
});
