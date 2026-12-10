interface LogFn {
  (fields: object, msg?: string): void;
  (msg: string): void;
}

/** The logging calls the harness makes; a pino logger satisfies it. */
export interface Logger {
  debug: LogFn;
  info: LogFn;
  warn: LogFn;
  error: LogFn;
}

const nothing = () => {};

/** A logger that drops every record. */
export const silentLogger: Logger = {
  debug: nothing,
  info: nothing,
  warn: nothing,
  error: nothing,
};
