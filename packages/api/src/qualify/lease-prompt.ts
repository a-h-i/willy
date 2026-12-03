import { createHash } from "node:crypto";
import {
  buildQualifyPrompt,
  JOBS,
  type LeaseLlm,
  type LlmRequest,
  qualifyOutputSchema,
} from "@willy/shared";
import { z } from "zod";

/** Hex SHA-256 of a prompt: its system and user parts joined by a blank line. */
export function promptSha256(prompt: { system: string; user: string }): string {
  return createHash("sha256").update(`${prompt.system}\n\n${prompt.user}`).digest("hex");
}

/** The model call a fit's lease hands the worker and its prompt's SHA-256; throws when the payload is not a fit's. */
export function fitRequest(payload: unknown, lease: LeaseLlm): { llm: LlmRequest; sha256: string } {
  const fit = JOBS.qualify_fit.payload.parse(payload);
  const prompt = buildQualifyPrompt(fit, lease);
  const jsonSchema = z.toJSONSchema(qualifyOutputSchema(fit)) as Record<string, unknown>;
  const { provider, model, options } = lease;
  return {
    llm: { provider, model, options, ...prompt, jsonSchema },
    sha256: promptSha256(prompt),
  };
}
