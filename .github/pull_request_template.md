## Summary

<!-- Describe what this PR changes and why. -->

## Related Issue

<!-- Closes # -->

## Type of Change

- [ ] Bug fix (non-breaking change with regression test)
- [ ] Feature (non-breaking change with unit/integration/edge-case tests)
- [ ] Documentation / examples
- [ ] CI / tooling / maintenance

## Verification Checklist

- [ ] Added or updated unit tests under `test/unit/` for modified modules
- [ ] Added or updated integration tests under `test/integration/` when touching cross-module contracts or exports
- [ ] Kept zero runtime dependencies (`package.json` `dependencies` remains empty)
- [ ] `npm run typecheck` passes
- [ ] `npm run build` passes
- [ ] `npm run test:unit` and `npm run test:integration` pass
- [ ] `npm run test:coverage` meets coverage thresholds
- [ ] `npm run check:exports` and `npm run check:types` pass
