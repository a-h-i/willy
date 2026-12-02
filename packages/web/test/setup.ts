import { afterEach } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { MotionGlobalConfig } from "motion/react";

GlobalRegistrator.register();
MotionGlobalConfig.skipAnimations = true;

const { cleanup } = await import("@testing-library/react");
afterEach(cleanup);
