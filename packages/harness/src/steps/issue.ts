import type { z } from "zod";

/** The first issue of a refused value, as its path and message. */
export function firstIssue(error: z.ZodError): string {
  const issue = error.issues[0];
  if (!issue) return "refused";
  const path = issue.path.join("/");
  return path ? `${path}: ${issue.message}` : issue.message;
}
