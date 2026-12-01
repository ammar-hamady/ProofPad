# ProofPad

A LaTeX proof-writing workspace with live math preview and an explicitly calibrated Groq copilot.

## Run & Operate

- `pnpm --filter @workspace/proofpad run dev` — run the ProofPad web app
- `pnpm --filter @workspace/api-server run dev` — run the shared API server
- `pnpm run typecheck` — full typecheck across all packages
- `pnpm run build` — typecheck + build all packages
- `pnpm --filter @workspace/api-spec run codegen` — regenerate API hooks and Zod schemas from the OpenAPI spec
- Required secret for copilot calls: `GROQ_API_KEY` (server-side only)

## Stack

- pnpm workspaces, Node.js 24, TypeScript 5.9
- API: Express 5
- DB: PostgreSQL + Drizzle ORM
- Validation: Zod (`zod/v4`), `drizzle-zod`
- API codegen: Orval (from OpenAPI spec)
- Build: esbuild (CJS bundle)

## Where things live

- `artifacts/proofpad/` — React/Vite editor, CodeMirror source, and KaTeX preview
- `artifacts/api-server/src/routes/proofpad.ts` — rate-limited Groq suggestion and tidy endpoints
- `lib/api-spec/openapi.yaml` — source of truth for ProofPad API contracts
- `lib/api-client-react/` and `lib/api-zod/` — generated API hooks and validation schemas

## Architecture decisions

- Drafts stay in browser `localStorage`; ProofPad does not use accounts or a database.
- Groq requests run only in the shared API server; the provider key is never sent to the browser.
- Suggestions are explicitly requested, labeled unverified, and inserted only after a user action.

## Product

ProofPad lets users write LaTeX proofs, preview inline and display math, export `.tex` files, and request a hint, one next step, a placeholder skeleton, or an explicitly selected sketch. Tidy LaTeX presents changes for acceptance or rejection.

## User preferences

_Populate as you build — explicit user instructions worth remembering across sessions._

## Gotchas

- KaTeX renders math expressions for preview; it does not compile a complete LaTeX document.
- Keep the editor's help-level default at `hint`; never insert a copilot response automatically.

## Pointers

- See the `pnpm-workspace` skill for workspace structure, TypeScript setup, and package details
