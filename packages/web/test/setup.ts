import { afterEach } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { MotionGlobalConfig } from "motion/react";

GlobalRegistrator.register({ url: "http://localhost:3000/" });
MotionGlobalConfig.skipAnimations = true;

const { cleanup } = await import("@testing-library/react");
afterEach(cleanup);
