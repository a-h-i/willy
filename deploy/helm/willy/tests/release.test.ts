import { describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const SCRIPT = join(import.meta.dir, "../../../../scripts/release-chart.ts");

const release = (tag: string, out: string) =>
  Bun.spawnSync(["bun", SCRIPT, "--tag", tag, "--no-push", "--out", out], {
    stdout: "pipe",
    stderr: "pipe",
  });

const helm = (...args: string[]) => {
  const proc = Bun.spawnSync(["helm", ...args], { stdout: "pipe", stderr: "pipe" });
  if (!proc.success) throw new Error(proc.stderr.toString());
  return proc.stdout.toString();
};

describe("packaging a release", () => {
  test("a tag vX.Y.Z makes chart X.Y.Z whose default images are the release's", () => {
    const out = mkdtempSync(join(tmpdir(), "willy-chart-"));
    const proc = release("v0.1.0", out);
    expect(proc.stderr.toString()).toBe("");
    const tgz = proc.stdout.toString().trim();
    expect(tgz).toBe(join(out, "willy-0.1.0.tgz"));

    const chart = Bun.YAML.parse(helm("show", "chart", tgz)) as Record<string, string>;
    expect({ version: chart.version, appVersion: chart.appVersion }).toEqual({
      version: "0.1.0",
      appVersion: "0.1.0",
    });

    const rendered = helm(
      "template",
      "willy",
      tgz,
      "--set",
      "origin=https://willy.example",
      "--set",
      "storage.endpoint=https://files.example",
      "--set",
      "storage.bucket=willy",
      "--set",
      "storage.region=eu-central",
      "--set",
      "storage.credentials.name=willy-s3",
    );
    const images = [...rendered.matchAll(/image: "?(\S+\/willy-\w+:[^"\s]+)/g)].map((m) => m[1]);
    expect(images.length).toBeGreaterThan(0);
    for (const image of images) expect(image).toEndWith(":0.1.0");
    expect(rendered).toContain('app.kubernetes.io/version: "0.1.0"');
  });

  test("a prerelease tag keeps its prerelease part", () => {
    const out = mkdtempSync(join(tmpdir(), "willy-chart-"));
    expect(release("v0.2.0-rc.1", out).stdout.toString().trim()).toBe(
      join(out, "willy-0.2.0-rc.1.tgz"),
    );
  });

  for (const tag of ["0.1.0", "v0.1", "vlatest", "v01.0.0", "v0.1.0+build"]) {
    test(`refuses the tag ${tag}`, () => {
      const proc = release(tag, mkdtempSync(join(tmpdir(), "willy-chart-")));
      expect(proc.success).toBe(false);
      expect(proc.stderr.toString()).toContain(`not a release tag vX.Y.Z: ${tag}`);
    });
  }
});
