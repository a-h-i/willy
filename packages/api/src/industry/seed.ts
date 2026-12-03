import type { AnchorInput } from "@willy/shared";
import type { Db } from "../db/client";
import { industryAnchors } from "../db/schema";

/** The industry vocabulary willy starts with. */
export const STARTER_ANCHORS: (AnchorInput & { key: string })[] = [
  {
    key: "software-saas",
    label: "Software and SaaS",
    description:
      "Companies that build and sell software products or software as a service. e.g. business software, SaaS platform, enterprise applications, CRM.",
  },
  {
    key: "developer-tools",
    label: "Developer tools",
    description:
      "Tools, APIs and platforms that software engineers use to build, test and run code. e.g. APIs and SDKs, databases, CI/CD, code editors.",
  },
  {
    key: "artificial-intelligence",
    label: "Artificial intelligence",
    description:
      "Companies whose main product is machine learning or AI models and agents. e.g. generative AI, machine learning models, AI agents, computer vision.",
  },
  {
    key: "cybersecurity",
    label: "Cybersecurity",
    description:
      "Security of systems, networks, data and identities. e.g. penetration testing, threat detection, data privacy, identity and access.",
  },
  {
    key: "cloud-hosting",
    label: "Cloud and hosting",
    description:
      "Cloud infrastructure, hosting, data centres and IT operations. e.g. cloud computing, web hosting, Kubernetes, observability and monitoring.",
  },
  {
    key: "fintech",
    label: "Fintech and banking",
    description:
      "Financial services, banking, payments and the software that runs them. e.g. payments, lending, accounting software, regulatory compliance.",
  },
  {
    key: "insurance",
    label: "Insurance",
    description:
      "Insurers, insurance brokers and insurance software. e.g. insurance broker, claims handling, underwriting, policy administration.",
  },
  {
    key: "healthcare",
    label: "Healthcare",
    description:
      "Hospitals, clinics, medical care, life sciences and health technology. e.g. hospital, patient care, medical devices, biotech.",
  },
  {
    key: "education",
    label: "Education",
    description:
      "Schools, universities, training and learning technology. e.g. edtech, online courses, e-learning platform, university.",
  },
  {
    key: "ecommerce-retail",
    label: "E-commerce and retail",
    description:
      "Shops and online stores that sell goods to consumers. e.g. online store, retail chain, marketplace, consumer goods.",
  },
  {
    key: "logistics",
    label: "Logistics and transport",
    description:
      "Moving goods and people: freight, shipping, supply chain and public transport. e.g. freight forwarding, supply chain, warehousing, railways.",
  },
  {
    key: "manufacturing",
    label: "Manufacturing",
    description:
      "Factories and industrial companies that make physical products. e.g. industrial production, machinery, automotive parts, factory automation.",
  },
  {
    key: "energy-utilities",
    label: "Energy and utilities",
    description:
      "Electricity, gas, water and renewable energy supply and networks. e.g. power distribution, renewable energy, water utility, oil and gas.",
  },
  {
    key: "construction-real-estate",
    label: "Construction and real estate",
    description:
      "Building, civil engineering, property and facilities. e.g. construction works, road building, real estate, facility management.",
  },
  {
    key: "media-marketing",
    label: "Media and marketing",
    description:
      "Advertising, marketing, publishing, news and entertainment. e.g. marketing agency, advertising, news publisher, content creation.",
  },
  {
    key: "telecommunications",
    label: "Telecommunications",
    description:
      "Telecom operators and network connectivity services. e.g. mobile operator, internet service provider, fibre network, data transmission.",
  },
  {
    key: "public-sector",
    label: "Public administration",
    description:
      "Government bodies, municipalities, public agencies and defence. e.g. ministry, city council, public authority, police.",
  },
  {
    key: "professional-services",
    label: "Professional services",
    description:
      "Consulting, legal, accounting, recruiting and other business services. e.g. management consulting, law firm, recruitment, audit.",
  },
  {
    key: "travel-hospitality",
    label: "Travel and hospitality",
    description:
      "Hotels, restaurants, tourism and travel services. e.g. hotel, restaurant, travel agency, tourism.",
  },
  {
    key: "agriculture-food",
    label: "Agriculture and food",
    description:
      "Farming, forestry, fishing and food production. e.g. agriculture, food processing, forestry, farm.",
  },
];

/** Inserts the starter anchors missing by key, leaving any already there as they are. */
export async function seedAnchors(db: Db, now: Date = new Date()): Promise<void> {
  await db
    .insert(industryAnchors)
    .values(STARTER_ANCHORS.map((a) => ({ ...a, createdAt: now, updatedAt: now })))
    .onConflictDoNothing({ target: industryAnchors.key });
}
