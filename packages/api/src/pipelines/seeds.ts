import type { PipelineSeed } from "../engine/seed";

/** The Manual pipeline: a click adds the rows it carries as companies. */
const manual: PipelineSeed = {
  slug: "manual",
  build: () => ({
    name: "Manual",
    doc: {
      nodes: [
        { id: "click", type: "click", config: {}, position: { x: 0, y: 0 } },
        { id: "manual", type: "manual", config: {}, position: { x: 240, y: 0 } },
      ],
      edges: [{ from: { node: "click", port: "out" }, to: { node: "manual", port: "in" } }],
    },
  }),
};

/** willy's default pipelines, in seeding order. */
export const PIPELINE_SEEDS: PipelineSeed[] = [manual];
