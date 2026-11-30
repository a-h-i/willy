import { loadConfig } from "./config";
import { runWorker } from "./runner";

const ctl = new AbortController();
process.on("SIGINT", () => ctl.abort());
process.on("SIGTERM", () => ctl.abort());

const outcome = await runWorker(loadConfig(), { signal: ctl.signal });
process.exit(outcome === "unauthorized" ? 1 : 0);
