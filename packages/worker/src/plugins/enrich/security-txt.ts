const FIELD =
  /^(contact|expires|encryption|acknowledgments|preferred-languages|canonical|policy|hiring|csaf)[ \t]*:[ \t]*(.*)$/i;

/** What an RFC 9116 security.txt body declares: any field present, a Contact, and a past Expires. */
export function securityTxtOf(
  text: string,
  now: Date,
): { present: boolean; contact: boolean; expired: boolean } {
  let present = false;
  let contact = false;
  let expired = false;
  for (const line of text.split(/\r?\n/)) {
    const m = FIELD.exec(line);
    if (!m) continue;
    present = true;
    const name = (m[1] ?? "").toLowerCase();
    const value = (m[2] ?? "").trim();
    if (name === "contact" && value) contact = true;
    if (name === "expires") {
      const at = Date.parse(value);
      if (!Number.isNaN(at) && at < now.getTime()) expired = true;
    }
  }
  return { present, contact, expired };
}
