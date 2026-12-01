import type { SignalStrength } from "@willy/shared";

export interface Rule {
  match: RegExp;
  provider: string;
  strength: SignalStrength;
}

export interface HeaderRule extends Rule {
  header: string;
}

export const MX_RULES: Rule[] = [
  { match: /(^|\.)(google|googlemail)\.com$/, provider: "Google Workspace", strength: "strong" },
  { match: /\.(mail\.protection\.)?outlook\.com$/, provider: "Microsoft 365", strength: "strong" },
  { match: /(^|\.)zoho\.(com|eu|in|com\.au)$/, provider: "Zoho Mail", strength: "strong" },
  { match: /\.messagingengine\.com$/, provider: "Fastmail", strength: "strong" },
  { match: /(^|\.)(protonmail\.ch|proton\.me)$/, provider: "Proton Mail", strength: "strong" },
  {
    match: /^inbound-smtp\.[a-z0-9-]+\.amazonaws\.com$/,
    provider: "Amazon SES",
    strength: "strong",
  },
  { match: /(^|\.)mailgun\.org$/, provider: "Mailgun", strength: "strong" },
  { match: /(^|\.)postmarkapp\.com$/, provider: "Postmark", strength: "strong" },
];

export const TXT_RULES: Rule[] = [
  { match: /^google-site-verification=/i, provider: "Google", strength: "strong" },
  { match: /^MS=/i, provider: "Microsoft 365", strength: "strong" },
  { match: /^atlassian-domain-verification=/i, provider: "Atlassian", strength: "strong" },
  { match: /^docusign=/i, provider: "DocuSign", strength: "strong" },
  { match: /^facebook-domain-verification=/i, provider: "Meta", strength: "strong" },
  { match: /^stripe-verification=/i, provider: "Stripe", strength: "strong" },
  { match: /^apple-domain-verification=/i, provider: "Apple", strength: "strong" },
  { match: /^hubspot-developer-verification=/i, provider: "HubSpot", strength: "strong" },
  { match: /^zendeskverification=/i, provider: "Zendesk", strength: "strong" },
  { match: /^notion-domain-verification=/i, provider: "Notion", strength: "strong" },
  { match: /^1password-site-verification=/i, provider: "1Password", strength: "strong" },
  {
    match: /^v=spf1\b.*\binclude:_spf\.google\.com(\s|$)/i,
    provider: "Google Workspace",
    strength: "medium",
  },
  {
    match: /^v=spf1\b.*\binclude:spf\.protection\.outlook\.com(\s|$)/i,
    provider: "Microsoft 365",
    strength: "medium",
  },
  { match: /^v=spf1\b.*\binclude:sendgrid\.net(\s|$)/i, provider: "SendGrid", strength: "medium" },
  {
    match: /^v=spf1\b.*\binclude:servers\.mcsv\.net(\s|$)/i,
    provider: "Mailchimp",
    strength: "medium",
  },
  {
    match: /^v=spf1\b.*\binclude:spf\.mandrillapp\.com(\s|$)/i,
    provider: "Mandrill",
    strength: "medium",
  },
  { match: /^v=spf1\b.*\binclude:mailgun\.org(\s|$)/i, provider: "Mailgun", strength: "medium" },
  {
    match: /^v=spf1\b.*\binclude:amazonses\.com(\s|$)/i,
    provider: "Amazon SES",
    strength: "medium",
  },
  {
    match: /^v=spf1\b.*\binclude:spf\.mtasv\.net(\s|$)/i,
    provider: "Postmark",
    strength: "medium",
  },
  {
    match: /^v=spf1\b.*\binclude:mail\.zendesk\.com(\s|$)/i,
    provider: "Zendesk",
    strength: "medium",
  },
  {
    match: /^v=spf1\b.*\binclude:_spf\.salesforce\.com(\s|$)/i,
    provider: "Salesforce",
    strength: "medium",
  },
];

export const NS_RULES: Rule[] = [
  { match: /(^|\.)cloudflare\.com$/, provider: "Cloudflare", strength: "strong" },
  { match: /\.awsdns-[\w.-]+$/, provider: "AWS Route 53", strength: "strong" },
  { match: /(^|\.)googledomains\.com$/, provider: "Google Cloud DNS", strength: "strong" },
  { match: /(^|\.)azure-dns\.[a-z.]+$/, provider: "Azure DNS", strength: "strong" },
  { match: /(^|\.)digitalocean\.com$/, provider: "DigitalOcean", strength: "strong" },
  { match: /(^|\.)(hetzner\.(com|de)|first-ns\.de)$/, provider: "Hetzner", strength: "strong" },
  { match: /(^|\.)vercel-dns\.com$/, provider: "Vercel", strength: "strong" },
  { match: /(^|\.)nsone\.net$/, provider: "NS1", strength: "strong" },
  { match: /(^|\.)domaincontrol\.com$/, provider: "GoDaddy", strength: "strong" },
  { match: /(^|\.)registrar-servers\.com$/, provider: "Namecheap", strength: "strong" },
];

export const HOSTING_CNAME_RULES: Rule[] = [
  { match: /(^|\.)(vercel-dns\.com|vercel\.app)$/, provider: "Vercel", strength: "medium" },
  { match: /(^|\.)netlify\.(app|com)$/, provider: "Netlify", strength: "medium" },
  { match: /(^|\.)pages\.dev$/, provider: "Cloudflare Pages", strength: "medium" },
  { match: /\.cloudfront\.net$/, provider: "AWS CloudFront", strength: "medium" },
  { match: /(^|\.)s3[\w.-]*\.amazonaws\.com$/, provider: "AWS S3", strength: "medium" },
  { match: /\.elb\.amazonaws\.com$/, provider: "AWS ELB", strength: "medium" },
  { match: /\.amplifyapp\.com$/, provider: "AWS Amplify", strength: "medium" },
  { match: /(^|\.)(fly\.dev|fly\.io)$/, provider: "Fly.io", strength: "medium" },
  { match: /\.onrender\.com$/, provider: "Render", strength: "medium" },
  { match: /(^|\.)(herokuapp\.com|herokudns\.com)$/, provider: "Heroku", strength: "medium" },
  { match: /\.github\.io$/, provider: "GitHub Pages", strength: "medium" },
  { match: /(^|\.)(web\.app|firebaseapp\.com)$/, provider: "Firebase", strength: "medium" },
  { match: /\.run\.app$/, provider: "Google Cloud Run", strength: "medium" },
  { match: /\.azurewebsites\.net$/, provider: "Azure App Service", strength: "medium" },
  { match: /\.azurefd\.net$/, provider: "Azure Front Door", strength: "medium" },
  { match: /(^|\.)fastly\.net$/, provider: "Fastly", strength: "medium" },
  {
    match: /(^|\.)(akamaiedge|akamai|edgekey|edgesuite)\.net$/,
    provider: "Akamai",
    strength: "medium",
  },
  { match: /\.ondigitalocean\.app$/, provider: "DigitalOcean", strength: "medium" },
];

/** Hosting provider names for httpx `cdn_name` values of type "cloud" (the IP's owner). */
export const IP_OWNER_RULES: Rule[] = [
  { match: /^aws$/i, provider: "AWS", strength: "medium" },
  { match: /^azure$/i, provider: "Azure", strength: "medium" },
  { match: /^(gcp|google)$/i, provider: "Google Cloud", strength: "medium" },
  { match: /^oracle$/i, provider: "Oracle Cloud", strength: "medium" },
  { match: /^digitalocean$/i, provider: "DigitalOcean", strength: "medium" },
  { match: /^hetzner$/i, provider: "Hetzner", strength: "medium" },
];

export const HOSTING_HEADER_RULES: HeaderRule[] = [
  { header: "x_vercel_id", match: /./, provider: "Vercel", strength: "strong" },
  { header: "x_nf_request_id", match: /./, provider: "Netlify", strength: "strong" },
  { header: "x_amz_cf_id", match: /./, provider: "AWS CloudFront", strength: "strong" },
  { header: "via", match: /CloudFront/i, provider: "AWS CloudFront", strength: "strong" },
  { header: "x_amz_request_id", match: /./, provider: "AWS S3", strength: "strong" },
  { header: "fly_request_id", match: /./, provider: "Fly.io", strength: "strong" },
  { header: "x_render_origin_server", match: /./, provider: "Render", strength: "strong" },
  { header: "via", match: /heroku-router/i, provider: "Heroku", strength: "strong" },
  { header: "x_github_request_id", match: /./, provider: "GitHub Pages", strength: "strong" },
  { header: "x_fastly_request_id", match: /./, provider: "Fastly", strength: "strong" },
  { header: "x_azure_ref", match: /./, provider: "Azure Front Door", strength: "strong" },
];

export const HOSTING_SERVER_RULES: Rule[] = [
  { match: /^vercel$/i, provider: "Vercel", strength: "strong" },
  { match: /^netlify$/i, provider: "Netlify", strength: "strong" },
  { match: /^amazons3$/i, provider: "AWS S3", strength: "strong" },
  { match: /^awselb/i, provider: "AWS ELB", strength: "strong" },
  { match: /^github\.com$/i, provider: "GitHub Pages", strength: "strong" },
  { match: /^akamai/i, provider: "Akamai", strength: "strong" },
  { match: /^google frontend$/i, provider: "Google Cloud", strength: "medium" },
];

/** The first rule whose pattern matches the value. */
export const firstMatch = <R extends Rule>(rules: R[], value: string): R | undefined =>
  rules.find((r) => r.match.test(value));

/** Every rule whose pattern matches the value. */
export const allMatches = <R extends Rule>(rules: R[], value: string): R[] =>
  rules.filter((r) => r.match.test(value));
