---
name: error-handling
description: Apply error handling and recovery patterns in JavaScript/TypeScript or Node.js. Use when implementing error handling, retry logic, or when the user mentions domain errors, error recovery, error escalation.
---

# Error Handling

## JobScout application

Imported from metaskills 1.0.5 (Metarhia contributors, MIT). Examples illustrate choices.
Follow the [engineering standards](../../../docs/engineering-standards.md) and their
explicit control-flow rules. Preserve the approved error, redaction and recovery
contracts. Prefer existing contracts, injected dependencies and straightforward code.
Only introduce abstractions or specialized collections for an actual requirement.

## Error classification

- Programming errors: Bugs (TypeError, ReferenceError, assertion failures, etc.). Fix the code; do not catch and continue
- Operational errors: Expected failures (network timeout, file not found, invalid input, etc.). Handle gracefully with recovery, escalation, user notification, or logging

## Sync error handling

```javascript
try {
  const result = parse(input);
  return result;
} catch (error) {
  if (!isRecoverableParseFailure(error)) {
    throw error;
  }

  reportParseFailure(error);
  return defaultValue;
}
```

## Async error handling

```javascript
try {
  const data = await fetchData(url);
  return data;
} catch (error) {
  if (isConnectionRefused(error)) {
    return fallback();
  }

  throw error;
}
```

## DomainError

Structured business errors with codes for the API layer:

```javascript
({
  method: async ({ email }) => {
    const user = await domain.user.findByEmail(email);
    if (!user) {
      return new DomainError('ENOTFOUND');
    }

    return user;
  },
  errors: { ENOTFOUND: 'User not found' },
});
```

Domain layer throws plain errors; API layer translates to DomainError when needed.

## Error propagation across layers

```
domain throws Error → API catches → returns DomainError(code) → client gets structured error
```

Do not expose internal error details to clients; map to known error codes or general errors.

## Conventions

- Distinguish programmer vs operational errors; only recover from operational
- Preserve the existing error contract. Use expected failure values or stable API error
  codes where the caller handles them. Let programming defects surface.
- Handle known recoverable failures at the responsible boundary. Avoid duplicate logs.
- Implement graceful shutdown: stop accepting connections, drain existing, release resources
- Use retry with exponential backoff for transient failures (network, DB connections)
- Keep the process's fatal exit semantics when installing error handlers.

## Retry pattern

Apply only to classified transient failures on idempotent operations. Pass cancellation and use a bounded elapsed time, a capped backoff and jitter in production.

```javascript
const retry = async (fn, { attempts = 3, delay = 1000 } = {}) => {
  for (let i = 0; i < attempts; i++) {
    try {
      return await fn();
    } catch (error) {
      if (i === attempts - 1 || !isRetryable(error)) {
        throw error;
      }

      await new Promise((r) => setTimeout(r, delay * 2 ** i));
    }
  }
};
```

## Process-level handlers

```javascript
process.on('uncaughtException', (error) => {
  logFatalFailure('uncaught_exception', error);
  process.exit(1);
});

process.on('unhandledRejection', (reason) => {
  logFatalFailure('unhandled_rejection', reason);
  process.exit(1);
});
```

Log and exit on uncaughtException (state may be corrupted). Fix unhandled rejections as bugs. If a custom fatal handler is installed, log sanitized diagnostics and exit nonzero.

## Graceful shutdown

Track connections and drain before exit:

```javascript
const connections = new Map();

server.on('connection', (conn) => {
  const res = null;
  connections.set(conn, res);
  conn.on('close', () => connections.delete(conn));
});

const shutdown = () => {
  server.close(() => {
    freeResources();
    process.exit(0);
  });
  for (const [conn, res] of connections) {
    if (res) {
      res.end('Server shutting down');
    }

    conn.destroy();
  }
};

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
```
