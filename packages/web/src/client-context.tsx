import { createContext, type ReactNode, useContext } from "react";
import { type ApiClient, client } from "./api";

const ClientContext = createContext<ApiClient>(client);

export function ClientProvider({ client, children }: { client: ApiClient; children: ReactNode }) {
  return <ClientContext.Provider value={client}>{children}</ClientContext.Provider>;
}

export function useClient(): ApiClient {
  return useContext(ClientContext);
}
