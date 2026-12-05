import {
  type LlmSettings,
  PRE_RESEARCH_PROMPT_VERSION,
  QUALIFY_PROMPT_VERSION,
  type ResearchModelSetting,
  researchRequirement,
} from "@willy/shared";
import { type SQL, sql } from "drizzle-orm";
import { fits, ruleResults, services } from "../db/schema";
import {
  researchActive,
  researchDueSql,
  researchReady,
  traitsDueSql,
  traitsRequirement,
} from "../research/due";

/** The prompt versions whose fits count as current against `version`: a pre-research fit stays current for the current prompt while research is off. */
export function currentPromptVersions(version: string, researchOn: boolean): string[] {
  return version === QUALIFY_PROMPT_VERSION && !researchOn
    ? [version, PRE_RESEARCH_PROMPT_VERSION]
    : [version];
}

/** True while the company's research or traits run or are due once it is ready, so their landing re-fits it. */
function researchPending(
  companyId: SQL,
  research: ResearchModelSetting,
  settings: LlmSettings,
  now: Date,
): SQL {
  return sql`(${researchActive(companyId)}
    OR (${researchReady(companyId, now)}
      AND (${researchDueSql(companyId, now, researchRequirement(research))}
        OR ${traitsDueSql(companyId, now, traitsRequirement(settings))})))`;
}

/** The company's services whose current fit used a prompt version that is not current against `version`, on an active service whose rules do not disqualify; with research on, none while its research is pending. */
export function oldPromptFits(
  companyId: SQL,
  version: string,
  settings: LlmSettings,
  now: Date,
): SQL {
  const { research } = settings;
  const current = sql.join(
    currentPromptVersions(version, research !== null).map((v) => sql`${v}`),
    sql`, `,
  );
  const pending =
    research === null ? sql`` : sql`AND NOT ${researchPending(companyId, research, settings, now)}`;
  return sql`SELECT ${fits.serviceId} AS service_id FROM ${fits}
    JOIN ${services} ON ${services.id} = ${fits.serviceId}
    LEFT JOIN ${ruleResults} ON ${ruleResults.companyId} = ${fits.companyId}
      AND ${ruleResults.serviceId} = ${fits.serviceId}
    WHERE ${fits.companyId} = ${companyId} AND ${fits.supersededAt} IS NULL
      AND ${fits.promptVersion} NOT IN (${current}) AND ${services.active}
      AND ${ruleResults.disqualified} IS NOT TRUE ${pending}`;
}
