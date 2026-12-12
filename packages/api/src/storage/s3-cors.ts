import { createHash } from "node:crypto";
import { AwsClient } from "aws4fetch";
import { STORE_TIMEOUT_MS, type StorageConfig } from "./store";

/** The one CORS rule a bucket needs: browsers on `origin` upload with presigned PUTs. */
export function browserUploadRule(origin: string) {
  return {
    AllowedOrigin: [origin],
    AllowedMethod: ["PUT"],
    AllowedHeader: ["*"],
    MaxAgeSeconds: 3600,
  };
}

function corsXml(origin: string): string {
  const rule = browserUploadRule(origin);
  const list = (tag: string, values: string[]) =>
    values.map((v) => `<${tag}>${v}</${tag}>`).join("");
  return (
    '<CORSConfiguration xmlns="http://s3.amazonaws.com/doc/2006-03-01/"><CORSRule>' +
    list("AllowedOrigin", rule.AllowedOrigin) +
    list("AllowedMethod", rule.AllowedMethod) +
    list("AllowedHeader", rule.AllowedHeader) +
    `<MaxAgeSeconds>${rule.MaxAgeSeconds}</MaxAgeSeconds></CORSRule></CORSConfiguration>`
  );
}

function corsUrl(config: StorageConfig): string {
  const url = new URL(config.internalEndpoint);
  if (config.virtualHosted) {
    url.hostname = `${config.bucket}.${url.hostname}`;
    url.pathname = "/";
  } else {
    url.pathname = `${url.pathname.replace(/\/$/, "")}/${config.bucket}`;
  }
  url.search = "cors";
  return url.toString();
}

/** Replaces the bucket's CORS rules with `browserUploadRule(origin)`, over the S3 API at the internal endpoint. */
export async function putBucketCors(config: StorageConfig, origin: string): Promise<void> {
  const body = corsXml(origin);
  const client = new AwsClient({
    accessKeyId: config.accessKeyId,
    secretAccessKey: config.secretAccessKey,
    region: config.region,
    service: "s3",
  });
  const res = await client.fetch(corsUrl(config), {
    method: "PUT",
    body,
    headers: {
      "content-type": "application/xml",
      "content-md5": createHash("md5").update(body).digest("base64"),
      "x-amz-content-sha256": createHash("sha256").update(body).digest("hex"),
    },
    signal: AbortSignal.timeout(STORE_TIMEOUT_MS),
  });
  if (!res.ok) {
    const code = (await res.text()).match(/<Code>([^<]*)<\/Code>/)?.[1] ?? "";
    throw new Error(`put bucket cors: ${res.status} ${code}`.trim());
  }
}
