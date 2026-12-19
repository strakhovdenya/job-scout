// Scan the bounded JSON before conversion, which would discard duplicate keys.
export function readDecisionsJson(
  body: Buffer | null,
): Record<string, unknown> | null {
  if (!body || body.length > 128 * 1024) {
    return null;
  }
  try {
    const text = new TextDecoder('utf-8', {
      fatal: true,
      ignoreBOM: true,
    }).decode(body);
    const tokens =
      /[ \t\r\n]*("(?:[^"\\]|\\(?:["\\/bfnrt]|u[0-9a-fA-F]{4}))*"|-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?|true|false|null|[{}[\]:,])/guy;
    let token: string | undefined;
    function advance() {
      token = tokens.exec(text)?.[1];
    }
    function at(expected: string) {
      return token === expected;
    }
    function take(expected: string) {
      if (token !== expected) {
        throw new SyntaxError('Unexpected JSON token');
      }
      advance();
    }
    function scan(depth: number) {
      if (!token || depth > 24) {
        throw new SyntaxError('Missing or deeply nested JSON value');
      }
      if (at('{')) {
        advance();
        const keys = new Set<string>();
        function member() {
          if (!token?.startsWith('"')) {
            throw new SyntaxError('Missing JSON member');
          }
          const key: unknown = JSON.parse(token);
          if (typeof key !== 'string' || !key.isWellFormed() || keys.has(key)) {
            throw new SyntaxError('Invalid or duplicate JSON member');
          }
          keys.add(key);
          advance();
          take(':');
          scan(depth + 1);
        }
        if (!at('}')) {
          member();
          while (at(',')) {
            advance();
            member();
          }
        }
        take('}');
        return;
      }
      if (at('[')) {
        advance();
        if (!at(']')) {
          scan(depth + 1);
          while (at(',')) {
            advance();
            scan(depth + 1);
          }
        }
        take(']');
        return;
      }
      if (/^[-\d]/u.test(token) && !Number.isFinite(Number(token))) {
        throw new SyntaxError('Non-finite JSON number');
      }
      advance();
    }
    advance();
    if (!at('{')) {
      return null;
    }
    scan(0);
    const value: unknown = JSON.parse(text);
    if (
      token !== undefined ||
      !value ||
      typeof value !== 'object' ||
      Array.isArray(value)
    ) {
      return null;
    }
    return Object.fromEntries(Object.entries(value));
  } catch {
    return null;
  }
}
