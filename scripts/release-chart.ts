// Packages the chart as release vX.Y.Z and pushes it: --tag v1.2.3 (--repo oci://<registry>/charts [--plain-http] | --no-push) [--out dir].
import { join } from "node:path";
import { parseArgs } from "node:util";

const CHART = join(import.meta.dir, "../deploy/helm/willy");
const RELEASE_TAG = /^v((0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(-[0-9A-Za-z.-]+)?)$/;

const { values } = parseArgs({
  options: {
    tag: { type: "string" },
    repo: { type: "string" },
    out: { type: "string", default: "dist" },
    "no-push": { type: "boolean", default: false },
    "plain-http": { type: "boolean", default: false },
  },
});

const fail = (message: string): never => {
  console.error(message);
  process.exit(1);
};

const helm = (...args: string[]) => {
  const proc = Bun.spawnSync(["helm", ...args], { stdout: "pipe", stderr: "inherit" });
  if (!proc.success) fail(`helm ${args[0]} failed`);
  return proc.stdout.toString();
};

const tag = values.tag ?? fail("--tag is required");
const version = RELEASE_TAG.exec(tag)?.[1] ?? fail(`not a release tag vX.Y.Z: ${tag}`);
if (!values["no-push"] && !values.repo) fail("--repo is required unless --no-push");

helm("package", CHART, "--version", version, "--app-version", version, "-d", values.out);
const tgz = join(values.out, `willy-${version}.tgz`);

if (!values["no-push"]) {
  const pushed = helm(
    "push",
    tgz,
    values.repo as string,
    ...(values["plain-http"] ? ["--plain-http"] : []),
  );
  console.error(pushed.trim());
}
console.log(tgz);
