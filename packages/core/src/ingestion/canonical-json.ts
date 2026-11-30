import { createHash } from 'node:crypto';

export function canonicalIngestionJson(value: unknown): string {
  if (
    value === null ||
    typeof value === 'string' ||
    typeof value === 'boolean' ||
    (typeof value === 'number' && Number.isFinite(value))
  ) {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return '[' + Array.from(value, canonicalIngestionJson).join(',') + ']';
  }
  if (
    typeof value === 'object' &&
    (Object.getPrototypeOf(value) === Object.prototype ||
      Object.getPrototypeOf(value) === null)
  ) {
    const fields = Object.keys(value)
      .sort()
      .map((key) => {
        const field: unknown = Reflect.get(value, key);
        return JSON.stringify(key) + ':' + canonicalIngestionJson(field);
      });
    return '{' + fields.join(',') + '}';
  }
  throw new TypeError('Expected a validated JSON value');
}

export function hashIngestionJson(value: unknown): string {
  return createHash('sha256')
    .update(canonicalIngestionJson(value), 'utf8')
    .digest('hex');
}
