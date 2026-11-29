import type { AttemptFailure } from '@job-scout/core';
import type { AttemptResponse, DispatchResponse } from './http-contracts.ts';

function parseHttpDate(value: string, headersAt: string): string | null {
  const date = new Date(value);
  if (Number.isFinite(date.getTime()) && date.toUTCString() === value) {
    return date.toISOString();
  }

  // Convert the two obsolete HTTP date formats to IMF-fixdate before checking the calendar.
  const asctimeMatch =
    /^(\w{3}) (\w{3}) ( [1-9]|\d{2}) (\d{2}:\d{2}:\d{2}) (\d{4})$/.exec(value);
  const rfc850Match =
    /^(\w+), (\d{2})-(\w{3})-(\d{2}) (\d{2}:\d{2}:\d{2}) GMT$/.exec(value);
  let canonicalDate: string;

  if (asctimeMatch) {
    const [, weekday, month, day, time, year] = asctimeMatch;
    const paddedDay = day?.padStart(2).replace(' ', '0');
    canonicalDate = `${weekday}, ${paddedDay} ${month} ${year} ${time} GMT`;
  } else if (rfc850Match) {
    const [, weekday, day, month, yearSuffix, time] = rfc850Match;
    const futureCutoff = new Date(headersAt);
    if (!Number.isFinite(futureCutoff.getTime())) {
      return null;
    }

    // Interpret a two-digit year more than 50 years ahead as its previous occurrence.
    futureCutoff.setUTCFullYear(futureCutoff.getUTCFullYear() + 50);
    const cutoffYear = futureCutoff.getUTCFullYear();
    let year = Math.floor(cutoffYear / 100) * 100 + Number(yearSuffix);
    const candidateDateMs = Date.parse(`${day} ${month} ${year} ${time} GMT`);
    if (candidateDateMs > futureCutoff.getTime()) {
      year -= 100;
    }

    canonicalDate = `${weekday?.slice(0, 3)}, ${day} ${month} ${year} ${time} GMT`;
    const parsed = new Date(canonicalDate);
    if (!Number.isFinite(parsed.getTime())) {
      return null;
    }

    const weekdays = [
      'Sunday',
      'Monday',
      'Tuesday',
      'Wednesday',
      'Thursday',
      'Friday',
      'Saturday',
    ];
    if (weekdays[parsed.getUTCDay()] !== weekday) {
      return null;
    }
  } else {
    return null;
  }

  const parsed = new Date(canonicalDate);
  if (
    !Number.isFinite(parsed.getTime()) ||
    parsed.toUTCString() !== canonicalDate
  ) {
    return null;
  }

  return parsed.toISOString();
}

export function parseRetryAfter(
  values: readonly string[],
  headersAt: string,
): AttemptResponse['retryAfter'] {
  if (values.length !== 1) {
    return null;
  }

  const value = values[0]?.trim();
  if (!value) {
    return null;
  }

  if (/^\d+$/.test(value)) {
    const seconds = Number(value);
    if (!Number.isSafeInteger(seconds)) {
      return null;
    }

    return { kind: 'delay_seconds', seconds };
  }

  const at = parseHttpDate(value, headersAt);
  if (at === null) {
    return null;
  }

  return { kind: 'http_date', at };
}

export function inspectBodyHeaders(
  response: DispatchResponse,
  requiresJson: boolean,
  maxBodyBytes: number,
):
  | { ok: true; declaredLength: number | null }
  | { ok: false; reason: AttemptFailure } {
  if (requiresJson) {
    const invalidHeaders = checkJsonHeaders(response);
    if (invalidHeaders) {
      return { ok: false, reason: invalidHeaders };
    }
  }

  const declaredLength = parseContentLength(response.contentLength);
  if (declaredLength !== null && declaredLength > maxBodyBytes) {
    return { ok: false, reason: 'body_limit' };
  }

  return { ok: true, declaredLength };
}

function parseContentLength(values: readonly string[]): number | null {
  if (values.length === 0) {
    return null;
  }

  const value = values[0]?.trim();
  if (values.length !== 1 || !value || !/^\d+$/.test(value)) {
    throw new Error('Invalid HTTP response length');
  }

  return Number(value);
}

function checkJsonHeaders(response: DispatchResponse): AttemptFailure | null {
  const [contentType] = response.contentType;
  const [encoding] = response.contentEncoding;
  // A single JSON media type may carry token or quoted-string parameters.
  const jsonMediaType =
    /^application\/json(?:[ \t]*;[ \t]*[!#$%&'*+.^_`|~0-9a-z-]+=(?:[!#$%&'*+.^_`|~0-9a-z-]+|"(?:[^"\\\r\n]|\\[^\r\n])*"))*$/i;
  if (
    response.contentType.length !== 1 ||
    !jsonMediaType.test(contentType?.trim() ?? '')
  ) {
    return 'invalid_media_type';
  }

  if (
    response.contentEncoding.length > 1 ||
    (encoding !== undefined && encoding.trim().toLowerCase() !== 'identity')
  ) {
    return 'invalid_encoding';
  }

  return null;
}
