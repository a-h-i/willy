import { PRE_RESEARCH_PROMPT_VERSION, QUALIFY_PROMPT_VERSION } from "@willy/shared";
import { type SQL, sql } from "drizzle-orm";
import { fits, ruleResults, services } from "../db/schema";

/** The prompt versions whose fits count as current against `version`: a pre-research fit stays current for the current prompt while research is off. */
export function currentPromptVersions(version: string, researchOn: boolean): string[] {
  return version === QUALIFY_PROMPT_VERSION && !researchOn
    ? [version, PRE_RESEARCH_PROMPT_VERSION]
    : [version];
}

/** The company's services whose current fit used a prompt version that is not current against `version`, on an active service whose rules do not disqualify. */
export function oldPromptFits(companyId: SQL, version: string, researchOn: boolean): SQL {
  const current = sql.join(
    currentPromptVersions(version, researchOn).map((v) => sql`${v}`),
    sql`, `,
  );
  return sql`SELECT ${fits.serviceId} AS service_id FROM ${fits}
    JOIN ${services} ON ${services.id} = ${fits.serviceId}
    LEFT JOIN ${ruleResults} ON ${ruleResults.companyId} = ${fits.companyId}
      AND ${ruleResults.serviceId} = ${fits.serviceId}
    WHERE ${fits.companyId} = ${companyId} AND ${fits.supersededAt} IS NULL
      AND ${fits.promptVersion} NOT IN (${current}) AND ${services.active}
      AND ${ruleResults.disqualified} IS NOT TRUE`;
}
