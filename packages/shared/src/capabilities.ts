import { z } from "zod";

export const CapabilitySchema = z.string().regex(/^[a-z0-9._-]+(:[a-z0-9._-]+)*$/);
export type Capability = z.infer<typeof CapabilitySchema>;
