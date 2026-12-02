/** Argon2 memory (KiB) and iterations; Bun's defaults apply when none is given. */
export type PasswordCost = { memoryCost: number; timeCost: number };

export const PASSWORD_SLOTS = 4;
export const PASSWORD_WAIT_MS = 2_000;

/** No password slot came free within the wait. */
export class PasswordBusyError extends Error {
  constructor() {
    super("password work is busy");
  }
}

export interface PasswordWork {
  hashPassword(password: string, cost?: PasswordCost): Promise<string>;
  verifyPassword(password: string, hash: string): Promise<boolean>;
  /** Verifies against a fixed hash, so an unknown email costs what a known one does. */
  burnVerify(password: string, cost?: PasswordCost): Promise<void>;
  /** Makes the fixed hash for `cost` now, so the first unknown email costs no extra hash. */
  prepareBurn(cost?: PasswordCost): void;
  /** Runs `work` in one of the slots, or throws `PasswordBusyError` when none comes free in time. */
  withSlot<T>(work: () => Promise<T>): Promise<T>;
}

/** A counting semaphore whose waiters give up after `waitMs`. */
function semaphore(slots: number, waitMs: number) {
  let free = slots;
  const waiting: (() => void)[] = [];

  const acquire = () =>
    new Promise<void>((resolve, reject) => {
      if (free > 0) {
        free--;
        resolve();
        return;
      }
      const take = () => {
        clearTimeout(timer);
        resolve();
      };
      const timer = setTimeout(() => {
        waiting.splice(waiting.indexOf(take), 1);
        reject(new PasswordBusyError());
      }, waitMs);
      waiting.push(take);
    });

  const release = () => {
    const next = waiting.shift();
    if (next) next();
    else free++;
  };

  return async <T>(work: () => Promise<T>): Promise<T> => {
    await acquire();
    try {
      return await work();
    } finally {
      release();
    }
  };
}

/** Password hashing and verification, at most `slots` at once. */
export function passwordWork({
  slots = PASSWORD_SLOTS,
  waitMs = PASSWORD_WAIT_MS,
}: {
  slots?: number;
  waitMs?: number;
} = {}): PasswordWork {
  const withSlot = semaphore(slots, waitMs);
  const burnHashes = new Map<string, Promise<string>>();
  const hash = (password: string, cost?: PasswordCost) =>
    Bun.password.hash(password, { algorithm: "argon2id", ...cost });

  const burnHash = (cost?: PasswordCost) => {
    const key = JSON.stringify(cost ?? null);
    let burn = burnHashes.get(key);
    if (!burn) {
      burn = hash(crypto.randomUUID(), cost);
      burn.catch(() => burnHashes.delete(key));
      burnHashes.set(key, burn);
    }
    return burn;
  };

  return {
    hashPassword: (password, cost) => withSlot(() => hash(password, cost)),
    verifyPassword: (password, digest) => withSlot(() => Bun.password.verify(password, digest)),
    burnVerify: (password, cost) =>
      withSlot(async () => {
        await Bun.password.verify(password, await burnHash(cost));
      }),
    prepareBurn: (cost) => {
      burnHash(cost);
    },
    withSlot,
  };
}

/** The process's password work, shared by every app that is given no other. */
export const defaultPasswords = passwordWork();

export const { hashPassword, verifyPassword, burnVerify } = defaultPasswords;
