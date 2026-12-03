import type { Capability } from "./capabilities";

export interface EmbedModel {
  name: string;
  repo: string;
  revision: string;
  dimensions: number;
  files: Record<string, { sha256: string; bytes: number }>;
}

export const EMBED_MODEL = {
  name: "potion-multilingual-128M",
  repo: "minishlab/potion-multilingual-128M",
  revision: "73908c3438cf03b6a01bcb9611d62b23d0726f08",
  dimensions: 256,
  files: {
    "model.safetensors": {
      sha256: "14b5eb39cb4ce5666da8ad1f3dc6be4346e9b2d601c073302fa0a31bf7943397",
      bytes: 512_361_560,
    },
    "tokenizer.json": {
      sha256: "19f1909063da3cfe3bd83a782381f040dccea475f4816de11116444a73e1b6a1",
      bytes: 18_616_131,
    },
  },
} as const satisfies EmbedModel;

const revisionOf = (m: Pick<EmbedModel, "revision">) => m.revision.slice(0, 12);

export const modelId = (m: Pick<EmbedModel, "name" | "revision">): string =>
  `${m.name}:${revisionOf(m)}`;

export const embedCapability = (m: Pick<EmbedModel, "name" | "revision">): Capability =>
  `embed:${m.name.toLowerCase()}:${revisionOf(m)}`;
