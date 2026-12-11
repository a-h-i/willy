import { clickNode, cronNode, subscribeNode } from "@willy/shared/nodes";
import { registerNodeType } from "../registry";

registerNodeType(clickNode);
registerNodeType(cronNode);
registerNodeType(subscribeNode);
