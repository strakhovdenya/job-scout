import { expect } from 'vitest';
import type { AttemptRequest } from '../../http-contracts.ts';

export const expectFeedRequest = (
  request: AttemptRequest | undefined,
  cursor: string | null,
) => {
  expect(request).toBeDefined();
  if (request === undefined) {
    return;
  }
  expect(request.source).toBe('jobicy');
  expect(request.phase).toBe('feed');
  const url = new URL(request.url);
  expect(url.origin).toBe('https://jobicy.com');
  expect(url.pathname).toBe('/api/jobs');
  expect(url.username).toBe('');
  expect(url.password).toBe('');
  expect(url.hash).toBe('');
  const profile = [
    ['count', '50'],
    ['geo', 'germany,europe,anywhere'],
    ['industry', 'engineering'],
  ];
  if (cursor !== null) {
    profile.push(['cursor', cursor]);
  }
  expect([...url.searchParams.entries()].sort()).toStrictEqual(profile.sort());
};
