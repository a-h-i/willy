import type { Capability } from "@willy/shared";
import { WORKER_REPORT_MAX_MESSAGE, type WorkerReport } from "@willy/shared/engine";
import type { Logger } from "@willy/shared/log";
import type { CooldownEvent } from "./cooldowns";
import type { LlmProblem } from "./llm/capabilities";

const REPORT_TIMEOUT_MS = 5000;

const warning = (kind: WorkerReport["kind"], message: string): WorkerReport => ({
  level: "warning",
  kind,
  message: message.slice(0, WORKER_REPORT_MAX_MESSAGE),
});

/** One warning per tool not found and per provider unreachable or without models. */
export function startupReports(
  tools: { missing: string[] },
  llm: { problems: LlmProblem[] },
): WorkerReport[] {
  return [
    ...tools.missing.map((bin) =>
      warning("tool_missing", `${bin} not found on PATH or not the expected tool`),
    ),
    ...llm.problems.map(({ provider, kind }) => {
      if (kind === "llm_key_rejected") {
        const capability: Capability = `llm:${provider}`;
        return { ...warning("quota_exhausted", `${capability} key rejected`), capability };
      }
      return warning(
        kind,
        kind === "llm_unreachable" ? `${provider} unreachable` : `${provider} lists no models`,
      );
    }),
  ];
}

/** Sends each report in turn, each bounded by `timeoutMs` and `signal`; a failed send is logged at warn and skipped. */
export async function sendReports(
  send: (report: WorkerReport, signal: AbortSignal) => Promise<void>,
  reports: WorkerReport[],
  log: Logger,
  { signal, timeoutMs = REPORT_TIMEOUT_MS }: { signal?: AbortSignal; timeoutMs?: number } = {},
): Promise<void> {
  for (const report of reports) {
    try {
      const bound = AbortSignal.timeout(timeoutMs);
      await send(report, signal ? AbortSignal.any([signal, bound]) : bound);
    } catch (err) {
      log.warn({ err, kind: report.kind }, "sending a report failed");
    }
  }
}

/** The warning filed once when a capability starts cooling. */
export function cooldownReport({
  capability,
  until,
  rejectedKey,
  unavailable,
  reason,
}: CooldownEvent): WorkerReport {
  const at = `${until.toISOString().slice(11, 16)} UTC`;
  if (unavailable) {
    return {
      ...warning(
        "capability_unavailable",
        `${capability} unavailable; retrying at ${at}: ${unavailable}`,
      ),
      capability,
    };
  }
  const message = rejectedKey
    ? `${capability} key rejected`
    : `${capability} quota exhausted${reason ? `: ${reason}` : ""}; cooling until ${at}`;
  return { ...warning("quota_exhausted", message), capability };
}
