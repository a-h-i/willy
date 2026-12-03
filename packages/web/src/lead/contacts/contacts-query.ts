import type { ContactsView } from "@willy/shared";
import type { ApiClient } from "../../api";

/** The lead's contacts; under `["lead", id]`, so a live lead payload refreshes it too. */
export const contactsQuery = (client: ApiClient, companyId: string) => ({
  queryKey: ["lead", companyId, "contacts"] as const,
  queryFn: async () => {
    const res = await client.leads[":companyId"].contacts.$get({ param: { companyId } });
    if (!res.ok) throw new Error(`request failed (${res.status})`);
    return (await res.json()) as ContactsView;
  },
});
