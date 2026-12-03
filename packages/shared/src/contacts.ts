import { z } from "zod";

/** The kind of person a contact is, for choosing whom to write to. */
export const ContactRoleSchema = z.enum([
  "founder",
  "executive",
  "technical",
  "sales",
  "product",
  "other",
]);
export type ContactRole = z.infer<typeof ContactRoleSchema>;
