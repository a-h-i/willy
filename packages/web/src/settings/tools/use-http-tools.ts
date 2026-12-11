import { useQuery } from "@tanstack/react-query";
import type { SavedHttpTool } from "@willy/shared/engine";
import { unwrap } from "../../api";
import { useClient } from "../../client-context";

export const HTTP_TOOLS_KEY = ["http-tools"] as const;

/** Every HTTP tool the app defines, by name. */
export function useHttpTools() {
  const client = useClient();
  return useQuery({
    queryKey: HTTP_TOOLS_KEY,
    queryFn: async () => unwrap<SavedHttpTool[]>(await client["http-tools"].$get()),
  });
}
