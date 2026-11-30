import { z } from "zod";

export const CapabilitySchema = z.string().regex(/^[a-z0-9._-]+(:[a-z0-9._-]+)*$/);
export type Capability = z.infer<typeof CapabilitySchema>;

/** Every offered capability plus all its segment prefixes, de-duplicated. */
export function expandCapabilities(offered: Capability[]): Capability[] {
  const out = new Set<Capability>();
  for (const cap of offered) {
    const segments = cap.split(":");
    for (let i = 1; i <= segments.length; i++) out.add(segments.slice(0, i).join(":"));
  }
  return [...out];
}

/** True when every required capability is offered exactly or as a segment prefix of an offered one. */
export function satisfies(required: Capability[], offered: Capability[]): boolean {
  const expanded = new Set(expandCapabilities(offered));
  return required.every((cap) => expanded.has(cap));
}
