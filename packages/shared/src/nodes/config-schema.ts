import { z } from "zod";
import type { NodeTypeDefinition } from "../engine/pipeline";

/** The parts of a JSON Schema the node config form reads; `editor` is a field's `.meta({ editor })`. */
export interface ConfigField {
  type?: string | string[];
  properties?: Record<string, ConfigField>;
  required?: string[];
  items?: ConfigField;
  enum?: unknown[];
  const?: unknown;
  default?: unknown;
  maxLength?: number;
  minimum?: number;
  maximum?: number;
  editor?: string;
}

/** The JSON Schema of a node type's config as a person types it, for building its form. */
export function configJsonSchema(def: NodeTypeDefinition): ConfigField {
  return z.toJSONSchema(def.configSchema, { io: "input" }) as ConfigField;
}
