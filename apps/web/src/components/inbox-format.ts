const MONTHS_UTC = [
  'Jan',
  'Feb',
  'Mar',
  'Apr',
  'May',
  'Jun',
  'Jul',
  'Aug',
  'Sep',
  'Oct',
  'Nov',
  'Dec',
] as const;

function parseIsoTimestamp(value: string | null): Date | null {
  if (value === null || value.trim().length === 0) {
    return null;
  }
  const timestamp = Date.parse(value);
  if (Number.isNaN(timestamp)) {
    return null;
  }
  return new Date(timestamp);
}

function padTwo(value: number): string {
  return String(value).padStart(2, '0');
}

/** Formats an ISO timestamp as a deterministic UTC date (e.g. "30 Dec 2026"). */
export function formatUtcDate(value: string | null): string {
  if (value === null || value.trim().length === 0) {
    return 'Not stated';
  }
  const date = parseIsoTimestamp(value);
  if (date === null) {
    return value;
  }
  const month = MONTHS_UTC[date.getUTCMonth()] ?? '';
  return `${date.getUTCDate()} ${month} ${date.getUTCFullYear()}`;
}

/** Formats an ISO timestamp as a deterministic UTC date and time (e.g. "31 Dec 2026, 06:02 UTC"). */
export function formatUtcDateTime(value: string | null): string {
  if (value === null || value.trim().length === 0) {
    return 'Not stated';
  }
  const date = parseIsoTimestamp(value);
  if (date === null) {
    return value;
  }
  const month = MONTHS_UTC[date.getUTCMonth()] ?? '';
  const hours = padTwo(date.getUTCHours());
  const minutes = padTwo(date.getUTCMinutes());
  return `${date.getUTCDate()} ${month} ${date.getUTCFullYear()}, ${hours}:${minutes} UTC`;
}

/** Formats a run duration between two ISO timestamps (e.g. "2m 1s"). */
export function formatRunDuration(
  startedAt: string,
  endedAt: string,
): string | null {
  const start = parseIsoTimestamp(startedAt);
  const end = parseIsoTimestamp(endedAt);
  if (start === null || end === null) {
    return null;
  }
  const diffMs = end.getTime() - start.getTime();
  if (diffMs < 0) {
    return null;
  }
  const totalSeconds = Math.round(diffMs / 1000);
  if (totalSeconds < 60) {
    return `${totalSeconds}s`;
  }
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  if (hours > 0) {
    return minutes > 0 ? `${hours}h ${minutes}m` : `${hours}h`;
  }
  return seconds > 0 ? `${minutes}m ${seconds}s` : `${minutes}m`;
}
