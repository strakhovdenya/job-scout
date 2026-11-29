---
name: js-conventions
description: Apply Metarhia JavaScript style. Use when writing or editing .js, .mjs, .ts files (with certain corrections for typescript), formatting code, or when the user asks about code style or linting.
---

# JavaScript Code Style

## JobScout application

Imported from metaskills 1.0.5 (Metarhia contributors, MIT). Examples illustrate choices.
Follow the [engineering standards](../../../docs/engineering-standards.md) and
JobScout's checked-in TypeScript, ESM, Prettier and ESLint configuration. Prefer existing
contracts, injected dependencies and straightforward code. Only introduce abstractions or
specialized collections for an actual requirement. Do not add tools or dependencies based on
an example.

Use following conventions for JavaScript and TypeScript code.

## Preparation

Review the repository's formatter and lint config. Run `pnpm check` for JobScout changes.

## Formatting

- Use single quotes and semicolons
- Let the repository formatter choose line width. Use explicit authorized paths for fixes.
- Use trailing commas in multiline arrays, objects, and params
- Keep one empty line between semantic blocks
- Use multiline braced control-flow bodies and one statement per line.

## Naming

- Use `camelCase` for variables and parameters
- Use `UpperCamelCase` for classes and types
- Use `UPPER_SNAKE_CASE` for constants
- Use `new` with capitalized constructor names
- Use `error` in catch blocks, not `err`
- Use short names (`e`, `i`) only in short one-line callbacks
- Use descriptive names in multiline callbacks (`event`, `index`, `item`)
- Use boolean prefixes: `is`, `has`, `can`, `should`
- Use singular names for entities and plural names for collections
- Use verb names for functions and handlers (`parse`, `create`, `handle`, `on`)
- Include units in numeric names (`timeoutMs`, `sizeBytes`) except options

## Best practices

- Prefer `const`, minimize `let`, never use `var`
- Prefer arrow functions (except prototype/class methods)
- Do not mutate input parameters; avoid `arguments`
- Keep functions small and single-purpose
- Decompose long expressions into intermediate variables
- Prefer explicit loops (`for`, `for..of`) in hot paths
- Use array methods when they improve readability
- Use `===` and `!==` only
- Keep return types consistent
- Use simple pure-value ternaries. Nested ternaries are prohibited.
- Use explicit branches for validation, authorization, security, errors and state transitions.
- Use descriptive code and document non-obvious decisions and invariants.
- Use iteration methods like `.map`, `.filter`, `.reduce` if it is good for code semantic
- Try to avoid `.forEach` if callback operates with outer context

## Optimizations (only for measured hot paths)

- Keep object shapes stable: same keys, types, and key order
- Change shape only in constructors and creational patterns; avoid mix-ins
- Use shape mutations only for metaprogramming
- Use `null` for empty reference types; use `undefined` for empty primitives
- Avoid array destructuring in assignments and loops; object destructuring is ok
- Keep hot functions monomorphic: stable arg count, types, and return types
- Avoid reading the same property from many unrelated object shapes
- Prefer string or number literals for status/codes; avoid mixing primitives with objects in one variable
- Keep objects that share a property to the same shape; avoid polymorphic hotspots
- Prefer fixed property access (`obj.x`) over dynamic keys (`obj[key]`)
- Keep arrays dense, avoid holes and mixed element kinds
- Initialize object fields in constructor/factory once and in one order
- Set field to `null` or `undefined`; avoid `delete`
- Move reusable callbacks outside loops
- Keep `try/catch`, spread/rest away from hot loops
- Use `Map` for dynamic key dictionaries, plain objects for fixed schemas
- Use `Set` for big and dynamic collections, prefer arrays for short and stable
- Use `Object.create(null)` for pure dictionaries
- Use typed arrays for numeric and binary workloads
- Reduce GC pressure: reuse arrays, objects, and buffers when safe
