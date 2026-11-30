import type { JOBS } from "@willy/shared";
import type { z } from "zod";
import type { Handler } from "./index";

type Ping = (typeof JOBS)["ping"];

export const ping: Handler<z.infer<Ping["payload"]>, z.infer<Ping["result"]>> = async (
  payload,
) => ({
  echoed: payload.message,
  at: new Date().toISOString(),
});
