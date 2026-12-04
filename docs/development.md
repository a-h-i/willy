# Development

## Checks

```sh
bun run lint && bun run test
```

- The tests need Postgres (`TEST_DATABASE_URL`) and a running NATS: after `bun run nats:up`, export its values as `TEST_NATS_URL`, `TEST_NATS_WS_URL`, `TEST_NATS_SIGNING_SEED` and `TEST_NATS_ACCOUNT` (the `WILLY_NATS_*` lines of `.env.local`, renamed).
- Tests that need NATS are skipped when these are unset, and fail when `CI=true`.
- `WILLY_LIVE_TESTS=1 mise exec -- bun run test` (the mise tools must be on `PATH`) also runs opt-in smoke tests against the real tools and sites. The GitHub one needs `WILLY_GITHUB_TOKEN`.
