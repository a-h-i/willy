import type { Rule, Service } from "@willy/shared";
import { and, eq, sql } from "drizzle-orm";
import type { Db } from "../db/client";
import { services } from "../db/schema";
import { touch } from "../live/touch";
import { markStarterRulesSeeded, starterRulesSeeded } from "../settings/repo";

const fact = (id: string, label: string, expr: string, effect: Rule["effect"]): Rule => ({
  id,
  label,
  kind: "fact",
  expr,
  effect,
});

const exists = (id: string, label: string, filter: string, points: number): Rule => ({
  id,
  label,
  kind: "signal",
  filter,
  test: { op: "exists" },
  effect: { points },
});

const APP_HOST = 's.value.host.matches("^(app|dashboard|console|portal|my)[.][^.]+[.]")';

const TOO_BIG = fact("team-over-50", "More than 50 people", "company.teamSize > 50", {
  disqualify: true,
});

export const STARTER_RULES: Record<string, { rules: Rule[]; llmThreshold: number }> = {
  "production-readiness": {
    llmThreshold: 35,
    rules: [
      fact("small-team", "Team of 15 or fewer", "company.teamSize <= 15", { points: 15 }),
      TOO_BIG,
      fact("recently-founded", "Founded in 2023 or later", "company.foundedYear >= 2023", {
        points: 10,
      }),
      exists(
        "launch-platform",
        "App on a launch platform",
        `s.type == "hosting" && ${APP_HOST} && s.value.provider in ["Vercel", "Netlify", "Render", "Fly.io", "Heroku", "Firebase", "Cloudflare Pages"]`,
        10,
      ),
      exists(
        "uses-stripe",
        "Uses Stripe",
        's.type == "txt_vendor" && s.value.vendor == "Stripe"',
        15,
      ),
    ],
  },
  "data-sovereignty": {
    llmThreshold: 25,
    rules: [
      exists(
        "trust-page",
        "Has a trust, security or subprocessors page",
        's.type == "page" && s.value.kind in ["trust", "security", "subprocessors"]',
        20,
      ),
      exists(
        "compliance-hiring",
        "Hiring for compliance or privacy roles",
        's.type == "job_post" && s.value.title.lowerAscii().matches("compliance|grc|governance|privacy|data protection|information security|infosec|ciso|soc ?2|iso ?27001")',
        25,
      ),
      exists(
        "trust-subdomain",
        "Has a trust subdomain",
        's.type == "subdomain" && s.value.kind == "trust"',
        10,
      ),
      fact("europe", "Based in Europe", 'company.region == "europe"', { points: 10 }),
      TOO_BIG,
    ],
  },
  "own-your-stack": {
    llmThreshold: 25,
    rules: [
      exists(
        "managed-hosting",
        "App on a managed platform",
        `s.type == "hosting" && ${APP_HOST} && s.value.provider in ["Vercel", "Netlify", "Heroku", "Render", "Fly.io", "AWS Amplify", "Google Cloud Run", "Azure App Service"]`,
        20,
      ),
      {
        id: "many-vendors",
        label: "Five or more vendors in DNS",
        kind: "signal",
        filter: 's.type == "txt_vendor"',
        test: { op: "atLeast", n: 5 },
        effect: { points: 10 },
      },
      exists(
        "platform-hiring",
        "Hiring for DevOps, SRE or platform roles",
        's.type == "job_post" && s.value.title.lowerAscii().matches("dev ?(sec)?ops|site reliability|(^|[^a-z])sre([^a-z]|$)|(^|[^a-z])platform.*engineer|engineer.*[^a-z]platform|infrastructure engineer|production engineer|kubernetes|cloud engineer")',
        25,
      ),
      exists(
        "infra-as-code",
        "Has infrastructure files",
        's.type == "infra_file" && s.value.kind in ["kubernetes", "helm", "terraform"]',
        15,
      ),
      TOO_BIG,
      fact("team-under-3", "Fewer than 3 people", "company.teamSize < 3", { disqualify: true }),
    ],
  },
};

const SEED: Service[] = [
  {
    slug: "production-readiness",
    name: "Production readiness review",
    pitch:
      "For founders whose product, often built fast or largely with AI tools, now faces real users, payments or an investor asking how solid it is. A written, risk-ranked review delivered in about a week with a follow-up call: architecture, data handling including tenant isolation, tests, deployment, running cost, behaviour under load, backups with a recovery drill, and security hygiene. It can also be written for an investor or buyer doing diligence. It is not a pen test, audit, certification or compliance sign-off.",
    priceNotes:
      "Review €2,500 (founding €1,500): written report and one call. Review and plan €4,000 (founding €2,400): adds a prioritised fix plan with estimates and a second call. The review fee is credited toward follow-on fixes.",
    targetSignals: [
      "recent launch or funding",
      "small team (2–15)",
      "fast or AI-built product",
      "payments or investor diligence ahead",
      "no visible tests, status page or recovery plan",
    ],
    disqualifiers: ["enterprise (>200 people)", "dedicated platform/SRE team"],
    priorityWeight: 1.0,
    active: true,
    rules: [],
    llmThreshold: 25,
  },
  {
    slug: "data-sovereignty",
    name: "Data sovereignty",
    pitch:
      "For companies asked by a customer, investor or regulator where their data lives, when the honest answer is spread across many vendors and never written down. Answers you can put in writing about where data lives, who can reach it and how failures are recovered: EU servers you control, self-hosted tools, a tested recovery plan, and clear separation of customer data. Follow-on implementation is quoted from the plan.",
    priceNotes:
      "Security questionnaire answers €2,000 (founding €1,200). Disaster recovery plan €2,000 (founding €1,200): RPO/RTO targets, written plan, runbook and a first restore run together. Customer data isolation review €1,500 (founding €900).",
    targetSignals: [
      "B2B SaaS selling to EU regulated buyers",
      "trust/security page or subprocessor list",
      "SOC 2 / ISO 27001 / security questionnaire mentions",
      "multi-tenant customer data",
      "US-hosted data with EU customers",
    ],
    disqualifiers: ["enterprise (>200 people)", "in-house compliance team"],
    priorityWeight: 0.8,
    active: true,
    rules: [],
    llmThreshold: 25,
  },
  {
    slug: "own-your-stack",
    name: "Own your stack",
    pitch:
      "For small companies whose cloud bill is growing faster than revenue and who can't say what it would take to leave their vendors. Move off over-rented, multi-vendor cloud onto infrastructure described in code, at lower cost and with data kept in-house, in optional steps that stop where the risk stops making sense: non-critical parts first (CI runners, preview environments), tune the current cloud, then a full production migration with cutover and a way back. No project is priced above six months of the saving the assessment finds.",
    priceNotes:
      "Infrastructure and cost assessment €900 (founding €540), credited toward later work. Later steps priced after the assessment. Care plans per platform: Watch €600/month, Care €1,200/month, Critical from €2,500/month.",
    targetSignals: [
      "rising cloud spend signals",
      "many cloud/SaaS vendors in DNS",
      "Vercel/Heroku/managed PaaS hosting",
      "hiring first DevOps/platform engineer",
      "Kubernetes interest",
    ],
    disqualifiers: ["enterprise (>200 people)", "fewer than 3 engineers"],
    priorityWeight: 0.4,
    active: true,
    rules: [],
    llmThreshold: 25,
  },
];

/** Inserts the default services, active and activated, when the table is empty. */
export async function seedServices(db: Db): Promise<void> {
  const existing = await db.select({ id: services.id }).from(services).limit(1);
  if (existing.length > 0) return;
  const activatedAt = new Date();
  await db.insert(services).values(SEED.map((service) => ({ ...service, activatedAt })));
}

/** Fills the starter rules of services that have none, once: later restarts never refill them. */
export async function seedStarterRules(db: Db): Promise<void> {
  if (await starterRulesSeeded(db)) return;
  await db.transaction(async (tx) => {
    for (const [slug, { rules, llmThreshold }] of Object.entries(STARTER_RULES)) {
      await tx
        .update(services)
        .set({
          rules,
          llmThreshold,
          rulesUpdatedAt: sql`now()`,
          updatedAt: sql`now()`,
          updatedBy: null,
          updatedVia: null,
        })
        .where(and(eq(services.slug, slug), sql`jsonb_array_length(${services.rules}) = 0`));
    }
    await markStarterRulesSeeded(tx);
    touch(tx, { kind: "settings" });
  });
}
