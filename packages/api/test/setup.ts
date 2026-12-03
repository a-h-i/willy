import { setDefaultTimeout } from "bun:test";

// Database tests run alongside other suites on one machine.
setDefaultTimeout(20_000);

// Tests never reach the NATS that .env.local names; real-NATS tests read TEST_NATS_* instead.
for (const name of Object.keys(process.env)) {
  if (name.startsWith("WILLY_NATS_")) delete process.env[name];
}
