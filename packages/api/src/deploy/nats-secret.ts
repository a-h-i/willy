import { readFileSync } from "node:fs";
import { natsSecrets } from "./setup";

const SERVICE_ACCOUNT = "/var/run/secrets/kubernetes.io/serviceaccount";
const KUBE_TIMEOUT_MS = 10_000;

/** Where and as whom to call the Kubernetes API, in which namespace. */
export interface KubeApi {
  base: string;
  token: string;
  namespace: string;
  ca?: string;
}

/** The Kubernetes API as the pod's service account sees it. */
export function inClusterKube(): KubeApi {
  const read = (file: string) => readFileSync(`${SERVICE_ACCOUNT}/${file}`, "utf8").trim();
  return {
    base: "https://kubernetes.default.svc",
    token: read("token"),
    namespace: read("namespace"),
    ca: read("ca.crt"),
  };
}

/** Creates Secret `name` of `instance` holding fresh NATS seeds unless it exists; an existing one is never changed. */
export async function ensureNatsSecret(
  kube: KubeApi,
  name: string,
  opts: { instance: string },
): Promise<"created" | "kept"> {
  const call = async (method: string, path: string, body?: unknown) =>
    fetch(`${kube.base}/api/v1/namespaces/${kube.namespace}/secrets${path}`, {
      method,
      headers: { authorization: `Bearer ${kube.token}`, "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(KUBE_TIMEOUT_MS),
      tls: kube.ca ? { ca: kube.ca } : undefined,
    });
  const found = await call("GET", `/${name}`);
  if (found.ok) return "kept";
  if (found.status !== 404) throw new Error(`get secret ${name}: ${found.status}`);
  const data = Object.fromEntries(
    Object.entries(natsSecrets()).map(([k, v]) => [k, Buffer.from(v).toString("base64")]),
  );
  const created = await call("POST", "", {
    apiVersion: "v1",
    kind: "Secret",
    metadata: {
      name,
      labels: { "app.kubernetes.io/name": "willy", "app.kubernetes.io/instance": opts.instance },
    },
    type: "Opaque",
    data,
  });
  if (!created.ok) throw new Error(`create secret ${name}: ${created.status}`);
  return "created";
}
