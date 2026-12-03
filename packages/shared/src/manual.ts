import { z } from "zod";
import { type DomainRejection, registrableDomain } from "./site";

const REJECTION_MESSAGES: Record<DomainRejection, string> = {
  no_domain: "Enter a domain, such as example.com.",
  no_company_domain: "That site hosts many companies' pages; enter the company's own domain.",
};

/** A typed domain or URL, as the registrable domain intake would give it. */
export const ManualDomainSchema = z
  .string()
  .trim()
  .transform((input, ctx) => {
    const result = registrableDomain(input);
    if ("domain" in result) return result.domain;
    ctx.addIssue({ code: "custom", message: REJECTION_MESSAGES[result.reason] });
    return z.NEVER;
  });

export const AddManualCompanySchema = z.object({ domain: ManualDomainSchema });
export type AddManualCompany = z.infer<typeof AddManualCompanySchema>;
