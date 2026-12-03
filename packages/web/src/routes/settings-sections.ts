export const SETTINGS_SECTIONS = [
  "sources",
  "industries",
  "ranking",
  "account",
  "workers",
] as const;
export type SettingsSection = (typeof SETTINGS_SECTIONS)[number];

/** The section named by a `section` search value, or undefined when it names none. */
export function parseSection(value: unknown): SettingsSection | undefined {
  return SETTINGS_SECTIONS.find((section) => section === value);
}
