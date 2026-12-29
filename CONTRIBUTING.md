# Contributing to flight-shield

Thank you for your interest in contributing.

## Before you open a PR

1. **Check for duplicates first.** Search open/closed issues and open PRs (`is:pr is:open`) before filing a new issue or starting a fix.
2. **Open an issue first** for significant changes — bugs, features, API changes. Small fixes (typos, docs) can go straight to a PR.
3. **Check whether an issue is already active.** Before coding on an issue:
   - Check the **Development** sidebar on the issue and search open PRs (`is:pr is:open #<number>`) to make sure nobody already opened a PR for it.
   - Leave a brief comment on the issue (for example, `"Working on this — plan: ..."`) before starting work. If no draft or ready PR is linked within **48 hours** of commenting (or review feedback goes unaddressed for **7 days**), other contributors are free to pick it up.
4. **Use a dedicated branch and link your issue.** Open PRs from a feature/fix branch on your fork (for example `fix/issue-46`), not your fork's `main` branch, and put `Closes #<number>` under **Related Issue** in the PR body.
5. **One concern per PR.** Keep pull requests focused; it makes review faster.

### Duplicate PR tie-breaker policy

When concurrent PRs target the same issue, selection follows this order:

1. **Correctness and edge-case coverage first** (strict TypeScript safety, regression tests covering edge cases, passing CI checks, and zero runtime dependencies).
2. **Earliest complete PR wins** when two implementations are equally complete and valid (subsequent duplicate PRs are thanked and closed cleanly to avoid merge conflicts).

## Development setup

```sh
git clone https://github.com/mayankcodes-dev/flight-shield.git
cd flight-shield
npm install
npm run build
npm test
```

## Rules

- **Tests are required.** Every bug fix must include a regression test named
  after the specific behaviour it proves. Every new feature or module change
  must include **unit tests** under `test/unit/` (covering happy path,
  validation bounds, and edge cases) and **integration tests** under
  `test/integration/` when spanning modules, HTTP/cache adapters, or exports.
- **No new runtime dependencies.** flight-shield is intentionally
  zero-dependency. Dev dependencies are fine.
- **TypeScript only.** All source lives in `src/`. Do not edit `dist/`.
- **Keep the public API minimal.** New exports must be justified.

## Running checks

```sh
npm run typecheck        # strict tsc check across src/, test/, and configs
npm run build            # tsup — ESM + CJS + DTS
npm run test:unit        # unit tests per source module (test/unit/)
npm run test:integration # cross-module, HTTP, Redis, dist, and examples (test/integration/)
npm run test:coverage    # unified suite with V8 coverage thresholds enforced
npm run check:exports    # publint export correctness
npm run check:types      # publint + @arethetypeswrong/cli tarball check
npm run smoke:workers    # build ESM and run the local Cloudflare Workers smoke test
npm run bench            # mitata benchmarks
```

`npm run smoke:workers` uses Miniflare and its local workerd binary (Node 20.18.1+ on a supported platform). It checks coalescing, UTF-8 snapshot sizing, and stale-while-revalidate after a soft purge with `nodejs_compat` disabled. No Cloudflare account or deployment is needed.

All checks must pass before a PR is merged. The `prepublishOnly` script runs
`typecheck`, `build`, `test`, and `check:exports` automatically on `npm publish`.

## Commit style

Use the [Conventional Commits](https://www.conventionalcommits.org/) format:

```
feat(shield): add waitUntil option for serverless runtimes
fix(batch): Map missing-key routes through resolveEntry
docs: update Redis adapter example in README
chore: bump version to 3.4.0
```

## Code of Conduct

This project follows the [Contributor Covenant Code of Conduct](./CODE_OF_CONDUCT.md).
By participating you agree to abide by its terms.
