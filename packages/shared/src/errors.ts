export interface DatabaseFields {
  code?: unknown;
  constraint_name?: unknown;
  table_name?: unknown;
}

export const chainOf = (err: unknown): Error[] => {
  const chain: Error[] = [];
  for (let e = err; e instanceof Error && !chain.includes(e); e = e.cause) chain.push(e);
  return chain;
};

const SQLSTATE = /^[0-9A-Z]{5}$/;

/** A Postgres driver error: a SQLSTATE `code` or a `severity`. */
export const isPostgresError = (e: Error & DatabaseFields) =>
  (typeof e.code === "string" && SQLSTATE.test(e.code)) || "severity" in e;

/** An error that carries a query or its parameters, or is a Postgres driver error. */
export const isDatabaseError = (e: Error) => "query" in e || "params" in e || isPostgresError(e);

/** Postgres quotes the offending value in data exceptions (class 22), so everything between the first and last quote is dropped from those messages. */
function messageOf(e: Error & DatabaseFields): string {
  return typeof e.code === "string" && e.code.startsWith("22")
    ? e.message.replace(/"[\s\S]*"/, '"…"')
    : e.message;
}

/** The message of the innermost cause, which for a wrapped database error is the database's own message without the query or its parameters. */
export function errorMessage(err: unknown): string {
  const chain = chainOf(err);
  const innermost = chain.at(-1);
  if (!innermost) return String(err);
  return chain.some(isDatabaseError) ? messageOf(innermost) : innermost.message;
}
