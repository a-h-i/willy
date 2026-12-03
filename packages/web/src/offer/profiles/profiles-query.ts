import type { CustomerProfileView } from "@willy/shared";
import { type ApiClient, unwrap } from "../../api";

/** The customer profiles query, by name. */
export const profilesQuery = (client: ApiClient) => ({
  queryKey: ["profiles"],
  queryFn: async () => unwrap<CustomerProfileView[]>(await client.offer.profiles.$get()),
});
