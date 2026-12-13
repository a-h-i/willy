import { describe, expect, test } from "bun:test";
import { join } from "node:path";

const CHART = join(import.meta.dir, "..");

type Doc = {
  kind: string;
  metadata: { name: string; labels?: Record<string, string>; annotations?: Record<string, string> };
  spec?: Record<string, unknown>;
};
type Values = Record<string, unknown>;

/** Values every render needs; tests override parts of them. */
const BASE: Values = {
  image: { tag: "1.2.3" },
  origin: "https://willy.example",
  storage: {
    endpoint: "https://files.example",
    bucket: "willy",
    region: "eu-central",
    credentials: { name: "willy-s3" },
  },
};

function render(values: Values = {}, chart = CHART): { ok: boolean; docs: Doc[]; error: string } {
  const merged = { ...BASE, ...values };
  const proc = Bun.spawnSync(
    ["helm", "template", "willy", chart, "--namespace", "willy", "-f", "-"],
    { stdin: Buffer.from(JSON.stringify(merged)), stdout: "pipe", stderr: "pipe" },
  );
  const out = proc.stdout.toString();
  const docs = proc.success
    ? out
        .split(/^---$/m)
        .map((part) => Bun.YAML.parse(part) as Doc | null)
        .filter((d): d is Doc => d !== null && typeof d === "object" && "kind" in d)
    : [];
  return { ok: proc.success, docs, error: proc.stderr.toString() };
}

const ok = (values: Values = {}, chart = CHART) => {
  const r = render(values, chart);
  if (!r.ok) throw new Error(r.error);
  return r.docs;
};
const find = (docs: Doc[], kind: string, suffix: string) =>
  docs.find((d) => d.kind === kind && d.metadata.name.endsWith(suffix));

type Container = {
  name: string;
  env?: {
    name: string;
    value?: string;
    valueFrom?: { secretKeyRef?: { name: string; key: string } };
  }[];
  securityContext?: Record<string, unknown>;
};
type PodSpec = {
  enableServiceLinks?: boolean;
  containers: Container[];
  initContainers?: Container[];
  securityContext?: Record<string, unknown>;
};
type PodTemplate = { metadata: { labels: Record<string, string> }; spec: PodSpec };

/** Pod templates of every Deployment and Job. */
const podTemplates = (docs: Doc[]) =>
  docs
    .filter((d) => d.kind === "Deployment" || d.kind === "Job")
    .map((d) => ({
      name: d.metadata.name,
      template: (d.spec as { template: PodTemplate }).template,
    }));

const env = (docs: Doc[], deployment: string) => {
  const d = find(docs, "Deployment", deployment) as Doc;
  const container = (d.spec as { template: PodTemplate }).template.spec.containers[0] as Container;
  return Object.fromEntries((container.env ?? []).map((e) => [e.name, e.value ?? e.valueFrom]));
};

type Policy = {
  podSelector: { matchLabels?: Record<string, string> };
  egress?: { to?: { ipBlock?: unknown }[]; ports?: { port: number }[] }[];
};
const policies = (docs: Doc[]) =>
  docs.filter((d) => d.kind === "NetworkPolicy").map((d) => d.spec as Policy);

const BARE = "must be a bare http(s) origin";

describe("the chart refuses values that would run broken", () => {
  const refusals: [string, Values, string[]][] = [
    ["a missing origin", { origin: "" }, ["origin is required"]],
    [
      "an origin with a path",
      { origin: "https://willy.example/app" },
      [BARE, "https://willy.example/app"],
    ],
    [
      "an origin with a trailing slash",
      { origin: "https://willy.example/" },
      [BARE, "https://willy.example/"],
    ],
    [
      "an origin with a query",
      { origin: "https://willy.example?x=1" },
      [BARE, "https://willy.example?x=1"],
    ],
    [
      "an origin with user info",
      { origin: "https://me@willy.example" },
      [BARE, "https://me@willy.example"],
    ],
    [
      "an origin that is not http(s)",
      { origin: "ftp://willy.example" },
      [BARE, "ftp://willy.example"],
    ],
    [
      "an origin with a port above 65535",
      { origin: "https://willy.example:70000" },
      ["origin's port must be 1 to 65535", "https://willy.example:70000"],
    ],
    ["an origin with capitals", { origin: "https://Willy.example" }, ["origin must be lowercase"]],
    [
      "an http origin with a route",
      { origin: "http://willy.example", route: { enabled: true, parentRefs: [{ name: "gw" }] } },
      ["origin must be https when route.enabled"],
    ],
    [
      "a route without parents",
      { route: { enabled: true, parentRefs: [] } },
      ["route.parentRefs is required"],
    ],
    [
      "password sign-in off without OIDC",
      { passwordLogin: false },
      ["passwordLogin: false needs oidc.issuer"],
    ],
    [
      "OIDC without a client id",
      { oidc: { issuer: "https://id.example" } },
      ["oidc.clientId is required"],
    ],
    [
      "an OIDC issuer that is not https",
      {
        oidc: { issuer: "http://id.example", clientId: "willy", clientSecret: { name: "oidc" } },
      },
      ["oidc.issuer must be an https URL", "http://id.example"],
    ],
    [
      "OIDC without a client secret",
      { oidc: { issuer: "https://id.example", clientId: "willy" } },
      ["oidc.clientSecret.name is required"],
    ],
    [
      "external Postgres without a Secret",
      { postgres: { mode: "external" } },
      ["postgres.external.secret.name is required"],
    ],
    [
      "backups without a destination",
      { postgres: { cloudnativepg: { backup: { enabled: true } } } },
      ["backup needs destinationPath"],
    ],
    [
      "storage without a region",
      { storage: { ...(BASE.storage as Values), region: "" } },
      ["storage.region is required"],
    ],
  ];
  const typos: [string, Values][] = [
    ["storage.cors.enable", { storage: { ...(BASE.storage as Values), cors: { enable: false } } }],
    ["nats.seeds.existingsecret", { nats: { seeds: { existingsecret: "x" } } }],
    ["oidc.clientSecret.nme", { oidc: { clientSecret: { nme: "x" } } }],
    [
      "postgres.cloudnativepg.backup.enable",
      { postgres: { cloudnativepg: { backup: { enable: true } } } },
    ],
    ["route.enable", { route: { enable: true } }],
    ["componentPodLabels.job", { componentPodLabels: { job: { a: "b" } } }],
    ["webService.selectorLabel", { webService: { selectorLabel: { a: "b" } } }],
    ["image.tg", { image: { tg: "1.0.0" } }],
    [
      "postgres.cloudnativepg.backup.credentials.regionkey",
      { postgres: { cloudnativepg: { backup: { credentials: { regionkey: "region" } } } } },
    ],
  ];
  for (const [key, values] of typos) {
    test(`refuses the unknown key ${key}`, () => {
      const r = render(values);
      expect(r.ok).toBe(false);
      expect(r.error).toContain("additional properties");
      expect(r.error).toContain(key.split(".").pop() as string);
    });
  }

  for (const [what, values, message] of refusals) {
    test(`refuses ${what}`, () => {
      const r = render(values);
      expect(r.ok).toBe(false);
      for (const part of message) expect(r.error).toContain(part);
    });
  }
});

/** Every container image the chart renders. */
const images = (docs: Doc[]) =>
  podTemplates(docs).flatMap(({ template }) =>
    [...template.spec.containers, ...(template.spec.initContainers ?? [])].map(
      (c) => (c as Container & { image: string }).image,
    ),
  );

describe("images", () => {
  test("the chart from the repository asks for an image tag rather than guessing one", () => {
    const r = render({ image: {} });
    expect(r.ok).toBe(false);
    expect(r.error).toContain(
      "image.tag is required when installing the chart from the repository",
    );
  });

  test("every willy image uses the image.tag given", () => {
    const willy = images(ok({ image: { tag: "sha-abc1234" } })).filter((i) =>
      i.includes("/willy-"),
    );
    expect(willy.length).toBeGreaterThan(0);
    for (const image of willy) expect(image).toEndWith(":sha-abc1234");
  });
});

describe("the origin", () => {
  test("an https origin sets the API's origin, the NATS WebSocket URL and the route's host", () => {
    const docs = ok({ route: { enabled: true, parentRefs: [{ name: "gw" }] } });
    const api = env(docs, "-api");
    expect(api.WILLY_WEB_ORIGIN).toBe("https://willy.example");
    expect(api.WILLY_NATS_WS_URL).toBe("wss://willy.example/nats");
    expect(api.WILLY_ALLOWED_HOSTS).toBe("willy.example,$(POD_IP)");
    const route = find(docs, "HTTPRoute", "willy") as Doc;
    expect((route.spec as { hostnames: string[] }).hostnames).toEqual(["willy.example"]);
  });

  test("the route keeps the NATS WebSocket open past the 60 s request timeout of the rest", () => {
    const docs = ok({ route: { enabled: true, parentRefs: [{ name: "gw" }] } });
    type Rule = {
      matches: { path: { type: string; value: string } }[];
      backendRefs: { name: string; port: number }[];
      timeouts: { request: string };
    };
    const rules = ((find(docs, "HTTPRoute", "willy") as Doc).spec as { rules: Rule[] }).rules;
    const byPath = Object.fromEntries(
      rules.map((r) => [`${r.matches[0]?.path.type} ${r.matches[0]?.path.value}`, r]),
    );
    expect(Object.keys(byPath).sort()).toEqual(["Exact /nats", "PathPrefix /"]);
    expect(byPath["Exact /nats"]?.timeouts.request).toBe("0s");
    expect(byPath["PathPrefix /"]?.timeouts.request).toBe("60s");
    for (const rule of rules) expect(rule.backendRefs).toEqual([{ name: "willy-web", port: 8080 }]);
  });

  test("an origin on port 65535 renders", () => {
    expect(render({ origin: "https://willy.example:65535" }).ok).toBe(true);
  });

  test("an http origin with a port keeps the port in the NATS URL when no route is made", () => {
    const docs = ok({ origin: "http://localhost:8080" });
    expect(env(docs, "-api").WILLY_NATS_WS_URL).toBe("ws://localhost:8080/nats");
    expect(docs.some((d) => d.kind === "HTTPRoute")).toBe(false);
  });
});

describe("sign-in", () => {
  test("OIDC values reach the API, the client secret by reference", () => {
    const docs = ok({
      passwordLogin: false,
      oidc: {
        issuer: "https://id.example",
        clientId: "willy",
        clientSecret: { name: "willy-oidc", key: "secret" },
        name: "Acme",
        allowedDomains: ["acme.example", "acme.test"],
        allowedGroups: ["sales"],
        trustEmail: true,
      },
    });
    const api = env(docs, "-api");
    expect(api.WILLY_PASSWORD_LOGIN).toBe("0");
    expect(api.WILLY_OIDC_ISSUER).toBe("https://id.example");
    expect(api.WILLY_OIDC_CLIENT_ID).toBe("willy");
    expect(api.WILLY_OIDC_CLIENT_SECRET).toEqual({
      secretKeyRef: { name: "willy-oidc", key: "secret" },
    });
    expect(api.WILLY_OIDC_NAME).toBe("Acme");
    expect(api.WILLY_OIDC_ALLOWED_DOMAINS).toBe("acme.example,acme.test");
    expect(api.WILLY_OIDC_GROUPS_CLAIM).toBe("groups");
    expect(api.WILLY_OIDC_ALLOWED_GROUPS).toBe("sales");
    expect(api.WILLY_OIDC_TRUST_EMAIL).toBe("1");
  });

  test("without an issuer no OIDC variable is set and password sign-in stays on", () => {
    const api = env(ok(), "-api");
    expect(Object.keys(api).filter((k) => k.startsWith("WILLY_OIDC_"))).toEqual([]);
    expect(api.WILLY_PASSWORD_LOGIN).toBe("1");
  });
});

describe("NATS seeds", () => {
  test("without an existing Secret, a hook Job creates one the API and NATS read", () => {
    const docs = ok();
    const job = find(docs, "Job", "-nats-seeds") as Doc;
    expect(job.metadata.annotations?.["helm.sh/hook"]).toBe("pre-install,pre-upgrade");
    expect(env(docs, "-api").WILLY_NATS_SIGNING_SEED).toEqual({
      secretKeyRef: { name: "willy-nats-seeds", key: "WILLY_NATS_SIGNING_SEED" },
    });
    expect(docs.some((d) => d.kind === "Secret")).toBe(false);
  });

  test("with an existing Secret there is no Job and every reader uses that Secret", () => {
    const docs = ok({ nats: { seeds: { existingSecret: "my-seeds" } } });
    expect(find(docs, "Job", "-nats-seeds")).toBeUndefined();
    expect(env(docs, "-api").WILLY_NATS_ACCOUNT).toEqual({
      secretKeyRef: { name: "my-seeds", key: "WILLY_NATS_ACCOUNT" },
    });
  });
});

describe("pods", () => {
  test("every container runs as a numeric non-root user", () => {
    for (const { name, template } of podTemplates(ok())) {
      for (const c of [...template.spec.containers, ...(template.spec.initContainers ?? [])]) {
        const user = c.securityContext?.runAsUser ?? template.spec.securityContext?.runAsUser;
        expect({ name, container: c.name, user: typeof user === "number" && user > 0 }).toEqual({
          name,
          container: c.name,
          user: true,
        });
      }
    }
  });

  test("the API, web and NATS are restarted when their health endpoint stays down, not on a blip", () => {
    type Probe = {
      httpGet: { path: string; port: string };
      periodSeconds: number;
      failureThreshold: number;
    };
    const docs = ok();
    for (const [name, atLeastSeconds] of [
      ["-api", 300],
      ["-web", 120],
      ["-nats", 120],
    ] as const) {
      const d = find(docs, "Deployment", name) as Doc;
      const c = (d.spec as { template: PodTemplate }).template.spec.containers[0] as Container & {
        readinessProbe: Probe;
        livenessProbe?: Probe;
      };
      expect(c.livenessProbe?.httpGet).toEqual(c.readinessProbe.httpGet);
      const window =
        (c.livenessProbe?.periodSeconds ?? 0) * (c.livenessProbe?.failureThreshold ?? 0);
      expect({ name, generous: window >= atLeastSeconds }).toEqual({ name, generous: true });
    }
  });

  test("no pod gets Kubernetes service links, which share willy's WILLY_ prefix", () => {
    const templates = podTemplates(ok());
    expect(templates.length).toBe(6);
    for (const { name, template } of templates) {
      expect({ name, links: template.spec.enableServiceLinks }).toEqual({ name, links: false });
    }
  });

  test("podLabels reach every pod, the hook Jobs and the Postgres cluster's", () => {
    const docs = ok({ podLabels: { "egress.example/s3": "allow" } });
    const templates = podTemplates(docs);
    expect(templates.map((t) => t.name).sort()).toEqual([
      "willy-api",
      "willy-background",
      "willy-nats",
      "willy-nats-seeds",
      "willy-storage-cors",
      "willy-web",
    ]);
    for (const { template } of templates) {
      expect(template.metadata.labels["egress.example/s3"]).toBe("allow");
    }
    const cluster = find(docs, "Cluster", "-postgres") as Doc;
    expect(
      (cluster.spec as { inheritedMetadata: { labels: Record<string, string> } }).inheritedMetadata
        .labels["egress.example/s3"],
    ).toBe("allow");
  });
});

describe("pod labels", () => {
  const POD_OF: Record<string, string> = {
    api: "willy-api",
    background: "willy-background",
    web: "willy-web",
    nats: "willy-nats",
    "nats-seeds": "willy-nats-seeds",
    "storage-cors": "willy-storage-cors",
  };
  const clusterLabels = (docs: Doc[]) =>
    (
      (find(docs, "Cluster", "-postgres") as Doc).spec as {
        inheritedMetadata?: { labels: Record<string, string> };
      }
    ).inheritedMetadata?.labels ?? {};

  for (const component of [...Object.keys(POD_OF), "postgres"]) {
    test(`componentPodLabels.${component} reach that component's pods only`, () => {
      const docs = ok({ componentPodLabels: { [component]: { "egress.example/s3": "allow" } } });
      const labelled = podTemplates(docs)
        .filter((t) => t.template.metadata.labels["egress.example/s3"] === "allow")
        .map((t) => t.name);
      expect(labelled).toEqual(component === "postgres" ? [] : [POD_OF[component] as string]);
      expect(clusterLabels(docs)["egress.example/s3"]).toBe(
        component === "postgres" ? "allow" : undefined,
      );
    });
  }

  test("a component's label wins over podLabels on the same key and renders once", () => {
    const r = render({
      podLabels: { tier: "all", shared: "yes" },
      componentPodLabels: { web: { tier: "web" }, postgres: { tier: "db" } },
    });
    if (!r.ok) throw new Error(r.error);
    const web = podTemplates(r.docs).find((t) => t.name === "willy-web");
    expect(web?.template.metadata.labels).toMatchObject({ tier: "web", shared: "yes" });
    expect(clusterLabels(r.docs)).toEqual({ tier: "db", shared: "yes" });
  });

  test("webService.selectorLabels go on the web pods and in the web Service's selector only", () => {
    const docs = ok({ webService: { selectorLabels: { "gw.example/backend": "true" } } });
    const labelled = podTemplates(docs)
      .filter((t) => t.template.metadata.labels["gw.example/backend"] === "true")
      .map((t) => t.name);
    expect(labelled).toEqual(["willy-web"]);
    const service = find(docs, "Service", "-web") as Doc;
    expect((service.spec as { selector: Record<string, string> }).selector).toMatchObject({
      "app.kubernetes.io/component": "web",
      "gw.example/backend": "true",
    });
    const deployment = find(docs, "Deployment", "-web") as Doc;
    expect(
      (deployment.spec as { selector: { matchLabels: Record<string, string> } }).selector
        .matchLabels["gw.example/backend"],
    ).toBeUndefined();
    const others = docs.filter((d) => d.kind === "Service" && !d.metadata.name.endsWith("-web"));
    for (const s of others) {
      expect(
        (s.spec as { selector?: Record<string, string> }).selector?.["gw.example/backend"],
      ).toBeUndefined();
    }
  });
});

describe("Postgres", () => {
  const BACKUP = {
    enabled: true,
    destinationPath: "s3://backups/",
    credentials: { name: "willy-backup" },
  };
  const backup = (extra: Values = {}, credentials: Values = {}) =>
    ok({
      postgres: {
        cloudnativepg: {
          backup: { ...BACKUP, ...extra, credentials: { ...BACKUP.credentials, ...credentials } },
        },
      },
    });
  const s3Credentials = (docs: Doc[]) =>
    (
      (find(docs, "ObjectStore", "-backup") as Doc).spec as {
        configuration: { s3Credentials: Record<string, unknown> };
      }
    ).configuration.s3Credentials;
  const scheduled = (docs: Doc[]) =>
    (find(docs, "ScheduledBackup", "-postgres") as Doc).spec as { immediate?: boolean };

  test("resources.postgres sets the cluster's resources, and none are set by default", () => {
    const resources = { requests: { cpu: "100m", memory: "512Mi" }, limits: { memory: "512Mi" } };
    const cluster = (docs: Doc[]) => (find(docs, "Cluster", "-postgres") as Doc).spec as Values;
    expect(cluster(ok({ resources: { postgres: resources } })).resources).toEqual(resources);
    expect(cluster(ok()).resources).toBeUndefined();
  });

  test("the backup store reads its region from the credentials Secret's regionKey", () => {
    expect(s3Credentials(backup({}, { regionKey: "region" })).region).toEqual({
      name: "willy-backup",
      key: "region",
    });
    expect(s3Credentials(backup()).region).toBeUndefined();
  });

  test("the scheduled backup runs at once on creation only with backup.immediate", () => {
    expect(scheduled(backup({ immediate: true })).immediate).toBe(true);
    expect(scheduled(backup()).immediate).toBe(false);
  });
});

describe("upgrades", () => {
  test("the background worker starts only once the database holds the image's migrations", () => {
    const docs = ok();
    const bg = find(docs, "Deployment", "-background") as Doc;
    const init = (bg.spec as { template: PodTemplate }).template.spec.initContainers ?? [];
    expect(init.map((c) => (c as Container & { command: string[] }).command.join(" "))).toEqual([
      "bun packages/api/src/cli/deploy-init.ts --wait-migrations",
    ]);
    const dbUrl = (init[0]?.env ?? []).find((e) => e.name === "DATABASE_URL");
    expect(dbUrl?.valueFrom).toEqual(env(docs, "-api").DATABASE_URL);
  });
});

describe("network policies", () => {
  test("no policy selects the NATS seeds Job, which must reach the Kubernetes API on upgrade", () => {
    const docs = ok();
    const job = podTemplates(docs).find((t) => t.name === "willy-nats-seeds");
    const labels = job?.template.metadata.labels ?? {};
    const selects = (p: Policy) =>
      Object.entries(p.podSelector.matchLabels ?? {}).every(([k, v]) => labels[k] === v);
    expect(Object.keys(labels).length).toBeGreaterThan(0);
    expect(policies(docs).filter(selects)).toEqual([]);
  });

  test("the internet rule covers IPv4 and IPv6, each with its own family's exceptions", () => {
    const docs = ok({
      networkPolicy: { internetEgress: { exceptCIDRs: ["10.0.0.0/8", "fd00::/8"] } },
    });
    const api = docs.find((d) => d.kind === "NetworkPolicy" && d.metadata.name === "willy-api");
    const blocks = (((api as Doc).spec as Policy).egress ?? [])
      .flatMap((r) => r.to ?? [])
      .map((t) => t.ipBlock)
      .filter((b) => b !== undefined);
    expect(blocks).toEqual([
      { cidr: "0.0.0.0/0", except: ["10.0.0.0/8"] },
      { cidr: "::/0", except: ["fd00::/8"] },
    ]);
  });

  test("the internet rule goes when internetEgress is off", () => {
    const has443 = (docs: Doc[]) =>
      policies(docs).some((p) =>
        (p.egress ?? []).some((r) => (r.ports ?? []).some((x) => x.port === 443)),
      );
    expect(has443(ok())).toBe(true);
    expect(has443(ok({ networkPolicy: { internetEgress: { enabled: false } } }))).toBe(false);
  });

  test("every policy carries the chart's labels and names its component", () => {
    for (const d of ok().filter((x) => x.kind === "NetworkPolicy")) {
      const labels = d.metadata.labels ?? {};
      expect({ name: d.metadata.name, instance: labels["app.kubernetes.io/instance"] }).toEqual({
        name: d.metadata.name,
        instance: "willy",
      });
      expect(d.metadata.name).toEndWith(`-${labels["app.kubernetes.io/component"]}`);
      expect(labels["app.kubernetes.io/managed-by"]).toBe("Helm");
    }
  });

  test("no policies when networkPolicy is off", () => {
    expect(policies(ok({ networkPolicy: { enabled: false } }))).toEqual([]);
  });
});

describe("Postgres", () => {
  test("external mode makes no cluster and reads the connection string from the named Secret", () => {
    const docs = ok({
      postgres: { mode: "external", external: { secret: { name: "db", key: "url" } } },
    });
    expect(docs.some((d) => d.kind === "Cluster")).toBe(false);
    expect(env(docs, "-api").DATABASE_URL).toEqual({ secretKeyRef: { name: "db", key: "url" } });
    const api = docs.find((d) => d.kind === "NetworkPolicy" && d.metadata.name === "willy-api");
    const egress = ((api as Doc).spec as Policy).egress ?? [];
    expect(
      egress.some((r) => r.to === undefined && (r.ports ?? []).some((x) => x.port === 5432)),
    ).toBe(true);
  });

  test("cloudnativepg mode reads the cluster's generated app Secret and keeps the cluster on uninstall", () => {
    const docs = ok();
    const cluster = find(docs, "Cluster", "-postgres") as Doc;
    expect(cluster.metadata.annotations?.["helm.sh/resource-policy"]).toBe("keep");
    expect(env(docs, "-api").DATABASE_URL).toEqual({
      secretKeyRef: { name: "willy-postgres-app", key: "uri" },
    });
  });
});
