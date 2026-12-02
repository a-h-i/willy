/** A number input's text as a number; blank is NaN so the schema refuses it. */
export const toNumber = (text: string) => (text.trim() === "" ? Number.NaN : Number(text));
