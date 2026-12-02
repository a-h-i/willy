import { useState } from "react";
import { issueLine } from "../api";

export interface FormIssue {
  path: PropertyKey[];
  message: string;
}

interface Problems {
  fields: Record<string, string>;
  lines: string[];
  attempt: number;
}

/** Sends each issue to the field whose key is its path or a prefix of it; the rest become form lines. */
function route(issues: FormIssue[], keys: readonly string[]) {
  const fields: Record<string, string> = {};
  const lines: string[] = [];
  for (const issue of issues) {
    const path = issue.path.map(String).join(".");
    const key = keys.find((k) => path === k || path.startsWith(`${k}.`));
    if (key) fields[key] ??= issue.message;
    else if (!lines.includes(issueLine(issue))) lines.push(issueLine(issue));
  }
  return { fields, lines };
}

/** Field errors keyed by issue path plus form-level lines; every rejection bumps `attempt`. */
export function useProblems(keys: readonly string[]) {
  const [problems, setProblems] = useState<Problems>({ fields: {}, lines: [], attempt: 0 });
  const set = (fields: Record<string, string>, lines: string[]) =>
    setProblems((cur) => ({ fields, lines, attempt: cur.attempt + 1 }));
  return {
    ...problems,
    clear: () => setProblems((cur) => ({ fields: {}, lines: [], attempt: cur.attempt })),
    issues: (found: FormIssue[]) => {
      const routed = route(found, keys);
      set(routed.fields, routed.lines);
    },
    fieldError: (key: string, message: string) => set({ [key]: message }, []),
    reject: (...lines: string[]) => set({}, lines),
    /** Routes the API's issues on a 400, else shows the fallback line. */
    async reply(res: { status: number; json(): Promise<unknown> }, fallback: string) {
      const body = res.status === 400 ? ((await res.json()) as { issues?: FormIssue[] }) : null;
      if (body?.issues?.length) {
        const routed = route(body.issues, keys);
        return set(routed.fields, routed.lines);
      }
      set({}, [fallback]);
    },
  };
}
