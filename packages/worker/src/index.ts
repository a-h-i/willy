import { loadConfig } from "./config";
import { runWorker } from "./runner";
import { discoverTools } from "./tools/discover";

const ctl = new AbortController();
process.on("SIGINT", () => ctl.abort());
process.on("SIGTERM", () => ctl.abort());

const outcome = await runWorker(loadConfig(), {
  signal: ctl.signal,
  extraCapabilities: await discoverTools(process.env),
});
process.exit(outcome === "unauthorized" ? 1 : 0);
