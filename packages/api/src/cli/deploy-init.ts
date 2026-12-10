import { parseArgs } from "node:util";
import { webOrigin } from "../config";
import { writeNatsConf } from "../deploy/setup";
import { allowBrowserUploads } from "../storage/garage";

const { values } = parseArgs({
  options: { "nats-conf": { type: "string" }, "garage-admin": { type: "string" } },
});

try {
  const natsConf = values["nats-conf"];
  if (natsConf) {
    await writeNatsConf(natsConf, process.env);
    console.log(`nats config written: ${natsConf}`);
  }
  const garage = values["garage-admin"];
  if (garage) {
    const token = process.env.WILLY_S3_ADMIN_TOKEN;
    const bucket = process.env.WILLY_S3_BUCKET || "willy";
    if (!token) throw new Error("WILLY_S3_ADMIN_TOKEN is required");
    const origin = webOrigin();
    await allowBrowserUploads(garage, token, bucket, origin);
    console.log(`object storage ready: bucket ${bucket}, cors ${origin}`);
  }
} catch (err) {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
}
