import { join } from "node:path";
import { parseArgs } from "node:util";
import { loadConfig, webOrigin } from "../config";
import { waitForMigrations } from "../deploy/migrations";
import { ensureNatsSecret, inClusterKube } from "../deploy/nats-secret";
import { writeNatsConf } from "../deploy/setup";
import { allowBrowserUploads } from "../storage/garage";
import { putBucketCors } from "../storage/s3-cors";

const { values } = parseArgs({
  options: {
    "nats-secret": { type: "string" },
    instance: { type: "string", default: "willy" },
    "wait-migrations": { type: "boolean" },
    "nats-conf": { type: "string" },
    "garage-admin": { type: "string" },
    "s3-cors": { type: "boolean" },
  },
});

try {
  if (values["wait-migrations"]) {
    await waitForMigrations(loadConfig().databaseUrl, join(import.meta.dir, "../../drizzle"), {
      onWait: (reason) => console.log(`waiting for the API's migrations (${reason})`),
    });
    console.log("database holds every migration of this image");
  }
  const natsSecret = values["nats-secret"];
  if (natsSecret) {
    const result = await ensureNatsSecret(inClusterKube(), natsSecret, {
      instance: values.instance,
    });
    console.log(`nats seeds secret ${natsSecret}: ${result}`);
  }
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
  if (values["s3-cors"]) {
    const storage = loadConfig().storage;
    if (!storage)
      throw new Error(
        "--s3-cors needs WILLY_S3_ENDPOINT, _BUCKET, _ACCESS_KEY_ID and _SECRET_ACCESS_KEY",
      );
    const origin = webOrigin();
    await putBucketCors(storage, origin);
    console.log(`bucket cors set: bucket ${storage.bucket}, cors ${origin}`);
  }
} catch (err) {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
}
