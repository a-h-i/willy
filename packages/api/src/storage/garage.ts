const ADMIN_TIMEOUT_MS = 5_000;

/** Calls Garage's admin API at `base`; null when it answers 404. */
export async function garageAdmin(
  base: string,
  token: string,
  path: string,
  body?: unknown,
): Promise<Record<string, unknown> | null> {
  const res = await fetch(`${base}${path}`, {
    method: body === undefined ? "GET" : "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(ADMIN_TIMEOUT_MS),
  });
  if (res.status === 404) return null;
  if (!res.ok)
    throw new Error(`garage admin ${path.split("?")[0]}: ${res.status} ${await res.text()}`);
  const text = await res.text();
  return text ? (JSON.parse(text) as Record<string, unknown>) : {};
}

/** The id of the bucket with this global alias, or null when there is none. */
export async function garageBucketId(
  base: string,
  token: string,
  alias: string,
): Promise<string | null> {
  const info = await garageAdmin(base, token, `/v2/GetBucketInfo?globalAlias=${alias}`);
  return typeof info?.id === "string" ? info.id : null;
}

/** Waits for the node's default bucket, then lets `origin` PUT to it; returns the bucket's id. */
export async function allowBrowserUploads(
  base: string,
  token: string,
  bucket: string,
  origin: string,
): Promise<string> {
  let id: string | null = null;
  // A fresh node creates its default bucket shortly after it reports healthy.
  for (let i = 0; i < 20 && !id; i++) {
    id = await garageBucketId(base, token, bucket);
    if (!id) await Bun.sleep(500);
  }
  if (!id) throw new Error(`bucket ${bucket} was not created`);
  await garageAdmin(base, token, `/v2/UpdateBucket?id=${id}`, {
    corsRules: [
      {
        AllowedOrigin: [origin],
        AllowedMethod: ["PUT"],
        AllowedHeader: ["*"],
        MaxAgeSeconds: 3600,
      },
    ],
  });
  return id;
}
