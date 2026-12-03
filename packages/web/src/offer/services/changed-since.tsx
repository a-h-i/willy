import { useQueryClient } from "@tanstack/react-query";
import type { ServiceView } from "@willy/shared";
import { type ApiClient, type ChangedSince, unwrap } from "../../api";
import { useClient } from "../../client-context";
import { entryTime } from "../../format";
import { Button } from "../../ui/button";
import { FormErrors } from "../../ui/field";

/** The services list query. */
export const servicesQuery = (client: ApiClient) => ({
  queryKey: ["services"],
  queryFn: async () => unwrap<ServiceView[]>(await client.services.$get()),
});

/** Refetches the services and returns the one under `slug`, undefined when it is gone. */
export function useReloadService() {
  const client = useClient();
  const queryClient = useQueryClient();
  return async (slug: string) =>
    (await queryClient.fetchQuery({ ...servicesQuery(client), staleTime: 0 })).find(
      (s) => s.slug === slug,
    );
}

/** "Changed by <name> at <time> via <via>", or "Changed at <time>" when who is unknown. */
export const changedSinceLine = ({ by, at, via }: ChangedSince) =>
  by
    ? `Changed by ${by.name} at ${entryTime(at)}${via ? ` via ${via}` : ""}`
    : `Changed at ${entryTime(at)}`;

/** "Last changed <time> by <name> via <via>", or "Last changed <time>" when who is unknown. */
export const lastChangeLine = ({
  updatedAt,
  updatedBy,
  updatedVia,
}: Pick<ServiceView, "updatedAt" | "updatedBy" | "updatedVia">) =>
  updatedBy
    ? `Last changed ${entryTime(updatedAt)} by ${updatedBy.name}${updatedVia ? ` via ${updatedVia}` : ""}`
    : `Last changed ${entryTime(updatedAt)}`;

/** The edits in `draft` that differ from `loaded`, by key. */
export function editedFields<T extends object>(draft: T, loaded: T): Partial<T> {
  return Object.fromEntries(
    Object.entries(draft).filter(
      ([key, value]) => JSON.stringify(value) !== JSON.stringify(loaded[key as keyof T]),
    ),
  ) as Partial<T>;
}

/** The changed-since line with a Reload button that brings the form up to date. */
export function ChangedSinceNotice({
  changed,
  onReload,
}: {
  changed: ChangedSince;
  onReload: () => void;
}) {
  return (
    <div className="flex flex-wrap items-center gap-3">
      <FormErrors lines={[changedSinceLine(changed)]} />
      <Button size="sm" onClick={onReload}>
        Reload
      </Button>
    </div>
  );
}
