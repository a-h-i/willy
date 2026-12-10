import { QuotaExhausted } from "@willy/harness";
import type { Signal, SignalStrength } from "@willy/shared";
import { siteOf } from "@willy/shared/site";
import { z } from "zod";
import { politeFetch } from "../../net/http";
import type { FetchCtx } from "../../net/web";
import type { ToolCtx } from "../../tools/ctx";
import { STEPS } from "../step-schemas";
import { nameGuesses, stamper } from "./common";

type Job = (typeof STEPS)["enrich_github"];
export interface GithubCtx extends ToolCtx, FetchCtx {
  env?: Record<string, string | undefined>;
}

type InfraKind = Extract<Signal, { type: "infra_file" }>["value"]["kind"];

const API = "https://api.github.com";
const TOP_REPOS = 3;
const MAX_ORG_CANDIDATES = 3;

const Org = z.looseObject({
  login: z.string(),
  public_repos: z.number().int(),
  blog: z.string().nullish(),
});
const Repos = z.array(z.looseObject({ name: z.string(), language: z.string().nullish() }));
const Contents = z.array(z.looseObject({ name: z.string(), type: z.string().nullish() }));

const FILE_KINDS: Record<string, InfraKind> = {
  dockerfile: "dockerfile",
  "docker-compose.yml": "compose",
  "docker-compose.yaml": "compose",
  "compose.yml": "compose",
  "compose.yaml": "compose",
  "vercel.json": "vercel",
  "netlify.toml": "netlify",
  "chart.yaml": "helm",
};

const DIR_KINDS: Record<string, InfraKind> = {
  helm: "helm",
  terraform: "terraform",
  k8s: "kubernetes",
  kubernetes: "kubernetes",
};

const infraKind = (entry: { name: string; type?: string | null }): InfraKind | undefined => {
  const name = entry.name.toLowerCase();
  if (entry.type === "dir") return DIR_KINDS[name];
  return name.endsWith(".tf") ? "terraform" : FILE_KINDS[name];
};

const QUOTA = "cred:github";

/** When GitHub allows requests again: `retry-after` seconds, else `x-ratelimit-reset` epoch seconds. */
function retryAfterOf(headers: Headers): Date | undefined {
  const wait = Number(headers.get("retry-after"));
  if (headers.has("retry-after") && Number.isFinite(wait))
    return new Date(Date.now() + wait * 1000);
  const reset = Number(headers.get("x-ratelimit-reset"));
  return headers.has("x-ratelimit-reset") && Number.isFinite(reset)
    ? new Date(reset * 1000)
    : undefined;
}

const LOGIN = /^[A-Za-z0-9][A-Za-z0-9-]{0,38}$/;

const orgOfLink = (link: string): { login: string; bare: boolean } | undefined => {
  try {
    const url = new URL(link);
    if (url.hostname !== "github.com" && url.hostname !== "www.github.com") return undefined;
    const segments = url.pathname.split("/").filter(Boolean);
    const login = segments[0] === "orgs" ? segments[1] : segments[0];
    if (!login || !LOGIN.test(login)) return undefined;
    return { login, bare: segments[0] === "orgs" || segments.length === 1 };
  } catch {
    return undefined;
  }
};

function candidateOrgs(payload: z.infer<Job["payload"]>): { login: string; linked: boolean }[] {
  const parsed = payload.githubLinks.flatMap((l) => orgOfLink(l) ?? []);
  const linked = [...parsed.filter((l) => l.bare), ...parsed.filter((l) => !l.bare)].map(
    (l) => l.login,
  );
  const guesses = nameGuesses(payload.domain, payload.name, LOGIN);
  const seen = new Set<string>();
  const out: { login: string; linked: boolean }[] = [];
  for (const [list, isLinked] of [
    [linked, true],
    [guesses, false],
  ] as const) {
    for (const login of list) {
      if (seen.has(login.toLowerCase())) continue;
      seen.add(login.toLowerCase());
      out.push({ login, linked: isLinked });
    }
  }
  return out.slice(0, MAX_ORG_CANDIDATES);
}

/** Looks up a GitHub organisation, its recent repositories' languages and infrastructure files. */
export async function enrichGithub(
  payload: z.infer<Job["payload"]>,
  ctx: GithubCtx,
): Promise<z.infer<Job["result"]>> {
  const token = (ctx.env ?? process.env).WILLY_GITHUB_TOKEN;
  if (!token) throw new Error("WILLY_GITHUB_TOKEN is not set");
  const stamp = stamper("github", new Date().toISOString());

  const get = async (path: string): Promise<unknown | undefined> => {
    const res = await politeFetch(`${API}${path}`, {
      signal: ctx.signal,
      fetch: ctx.fetch,
      spacingMs: ctx.spacingMs,
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: "application/vnd.github+json",
        "X-GitHub-Api-Version": "2022-11-28",
      },
    });
    const limited =
      (res.status === 403 || res.status === 429) &&
      (res.headers.get("x-ratelimit-remaining") === "0" || res.headers.has("retry-after"));
    if (limited) {
      await res.body?.cancel().catch(() => {});
      throw new QuotaExhausted(QUOTA, { retryAfter: retryAfterOf(res.headers) });
    }
    if (res.status === 401) {
      await res.body?.cancel().catch(() => {});
      throw new QuotaExhausted(QUOTA, { rejectedKey: true });
    }
    if (!res.ok) await res.body?.cancel().catch(() => {});
    if (res.status === 404) return undefined;
    if (!res.ok) throw new Error(`GET ${path} failed with HTTP ${res.status}`);
    return res.json();
  };

  for (const { login, linked } of candidateOrgs(payload)) {
    const org = Org.safeParse(await get(`/orgs/${login}`));
    if (!org.success) continue;
    const blogSite = org.data.blog ? siteOf(org.data.blog) : undefined;
    const strength: SignalStrength =
      blogSite !== undefined && blogSite === siteOf(payload.domain)
        ? "strong"
        : linked
          ? "medium"
          : "weak";
    const url = `https://github.com/${org.data.login}`;
    const repos = Repos.parse(
      (await get(`/orgs/${org.data.login}/repos?sort=pushed&per_page=10`)) ?? [],
    );
    const languages = [...new Set(repos.flatMap((r) => (r.language ? [r.language] : [])))];
    const signals: Signal[] = [
      {
        type: "github_org",
        ...stamp(url, strength),
        value: { login: org.data.login, publicRepos: org.data.public_repos, languages },
      },
    ];
    for (const repo of repos.slice(0, TOP_REPOS)) {
      let listing: z.infer<typeof Contents>;
      try {
        listing = Contents.parse(
          (await get(`/repos/${org.data.login}/${repo.name}/contents/`)) ?? [],
        );
      } catch (err) {
        if (err instanceof QuotaExhausted) throw err;
        ctx.signal.throwIfAborted();
        ctx.log(`contents of ${repo.name} skipped: ${err instanceof Error ? err.message : err}`);
        continue;
      }
      const seen = new Set<InfraKind>();
      for (const entry of listing) {
        const kind = infraKind(entry);
        if (!kind || seen.has(kind)) continue;
        seen.add(kind);
        signals.push({
          type: "infra_file",
          ...stamp(`${url}/${repo.name}`, strength),
          value: { repo: repo.name, path: entry.name, kind },
        });
      }
    }
    return STEPS.enrich_github.result.parse({ signals: signals.slice(0, 500) });
  }
  return STEPS.enrich_github.result.parse({ signals: [] });
}
