/**
 * Minimal ambient declaration for `express`.
 *
 * The sandboxed environment ships `express@5.2.1` in node_modules but NO
 * `@types/express` (and adding a dependency is forbidden here). This shim lets
 * `src/web/server.ts` type-check under `strict` without pulling in a new dep.
 * Types are intentionally loose (`any`) — the server code stays small and the
 * request/response handling is exercised by the curl smoke tests, not the type
 * checker. If `@types/express` is ever installed, delete this file.
 */
declare module "express" {
  const express: any;
  export = express;
}
