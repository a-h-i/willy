import { z } from "zod";
import { pageSchema } from "./pagination";

export const PASSWORD_MIN = 12;
export const PASSWORD_MAX = 128;
export const EMAIL_MAX = 254;
export const USER_NAME_MAX = 80;

/** Refuses a string containing a NUL character. */
export const noNul = z.refine<string>((s) => !s.includes("\u0000"), "must not contain NUL");

export const PasswordSchema = z.string().min(PASSWORD_MIN).max(PASSWORD_MAX).check(noNul);

/** An email address, trimmed and lower-cased. */
export const EmailSchema = z
  .string()
  .trim()
  .toLowerCase()
  .max(EMAIL_MAX)
  .check(noNul)
  .pipe(z.email());

export const UserNameSchema = z.string().trim().min(1).max(USER_NAME_MAX).check(noNul);

/** The signed-in user. */
export const MeSchema = z.object({
  id: z.uuid(),
  name: z.string(),
  email: z.string(),
  leadsLookedAt: z.iso.datetime().nullable(),
});
export type Me = z.infer<typeof MeSchema>;

export const AuthStatusSchema = z.object({
  setupRequired: z.boolean(),
  attachments: z.boolean(),
  oidc: z.object({ name: z.string() }).nullable(),
  passwordLogin: z.boolean(),
  user: MeSchema.nullable(),
});
export type AuthStatus = z.infer<typeof AuthStatusSchema>;

export const SetupRequestSchema = z.strictObject({
  code: z.string().min(1).max(64).check(noNul),
  name: UserNameSchema,
  email: EmailSchema,
  password: PasswordSchema,
});

export const LoginRequestSchema = z.strictObject({
  email: EmailSchema,
  password: z.string().min(1).max(PASSWORD_MAX).check(noNul),
});

/** A user as the team list shows them; `you` marks the signed-in user. */
export const UserSchema = z.object({
  id: z.uuid(),
  name: z.string(),
  email: z.string(),
  createdAt: z.iso.datetime(),
  disabledAt: z.iso.datetime().nullable(),
  you: z.boolean(),
});
export type User = z.infer<typeof UserSchema>;

export const UserPageSchema = pageSchema(UserSchema);
export type UserPage = z.infer<typeof UserPageSchema>;

export const NewUserSchema = z.strictObject({
  name: UserNameSchema,
  email: EmailSchema,
  password: PasswordSchema,
});
export type NewUser = z.infer<typeof NewUserSchema>;

/** A new user while password sign-in is off: they sign in with OIDC, so the password may be left out. */
export const NewUserPasswordOptionalSchema = NewUserSchema.extend({
  password: PasswordSchema.optional(),
});
export type NewUserPasswordOptional = z.infer<typeof NewUserPasswordOptionalSchema>;

export const ChangePasswordSchema = z.strictObject({
  current: z.string().min(1).max(PASSWORD_MAX).check(noNul),
  next: PasswordSchema,
});

export const ResetPasswordSchema = z.strictObject({ password: PasswordSchema });
