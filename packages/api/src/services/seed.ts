import type { Service } from "@willy/shared";
import type { Db } from "../db/client";
import { services } from "../db/schema";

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
  },
];

/** Inserts the default services, active and activated, when the table is empty. */
export async function seedServices(db: Db): Promise<void> {
  const existing = await db.select({ id: services.id }).from(services).limit(1);
  if (existing.length > 0) return;
  const activatedAt = new Date();
  await db.insert(services).values(SEED.map((service) => ({ ...service, activatedAt })));
}
