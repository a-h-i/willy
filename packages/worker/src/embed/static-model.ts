import { Tokenizer } from "@huggingface/tokenizers";

const CHUNK_ROWS = 4096;
const UNK_ID = 1;
const BARE_SPACE_ID = 4;

export interface StaticModel {
  /** One L2-normalised vector per text, null when no token of it is known. */
  embed(texts: string[]): (Float32Array | null)[];
}

interface TensorInfo {
  dtype: string;
  shape: number[];
  data_offsets: [number, number];
}

/** The first `dimensions` columns of the safetensors file's single F32 matrix, read in row chunks. */
async function loadTable(path: string, dimensions: number, chunkRows: number) {
  const file = Bun.file(path);
  const headerLength = Number(
    new DataView(await file.slice(0, 8).arrayBuffer()).getBigUint64(0, true),
  );
  const header: Record<string, TensorInfo> = JSON.parse(
    await file.slice(8, 8 + headerLength).text(),
  );
  const tensor = Object.entries(header).find(([name]) => name !== "__metadata__")?.[1];
  if (tensor?.dtype !== "F32" || tensor.shape.length !== 2) {
    throw new Error(`${path} does not hold one F32 matrix`);
  }
  const [rows = 0, cols = 0] = tensor.shape;
  if (cols < dimensions) throw new Error(`${path} has ${cols} columns, below ${dimensions}`);
  const table = new Float32Array(rows * dimensions);
  const base = 8 + headerLength + tensor.data_offsets[0];
  for (let row = 0; row < rows; row += chunkRows) {
    const count = Math.min(chunkRows, rows - row);
    const start = base + row * cols * 4;
    const chunk = new Float32Array(await file.slice(start, start + count * cols * 4).arrayBuffer());
    for (let i = 0; i < count; i++) {
      table.set(chunk.subarray(i * cols, i * cols + dimensions), (row + i) * dimensions);
    }
  }
  return { table, rows };
}

export async function loadStaticModel(
  files: Record<string, string>,
  dimensions: number,
  chunkRows = CHUNK_ROWS,
): Promise<StaticModel> {
  const tokenizerPath = files["tokenizer.json"];
  const tablePath = files["model.safetensors"];
  if (!tokenizerPath || !tablePath) throw new Error("model files are missing");
  const tokenizer = new Tokenizer(await Bun.file(tokenizerPath).json(), {});
  const { table, rows } = await loadTable(tablePath, dimensions, chunkRows);

  const embedOne = (text: string): Float32Array | null => {
    const ids = tokenizer.encode(text, { add_special_tokens: false }).ids;
    if (ids.every((id) => id === UNK_ID || id === BARE_SPACE_ID)) return null;
    const sum = new Float64Array(dimensions);
    for (const id of ids) {
      if (id >= rows) throw new Error(`token id ${id} is outside the ${rows}-row table`);
      for (let j = 0; j < dimensions; j++)
        sum[j] = (sum[j] ?? 0) + (table[id * dimensions + j] ?? 0);
    }
    const norm = Math.hypot(...sum);
    if (norm === 0) return null;
    return Float32Array.from(sum, (x) => x / norm);
  };

  return { embed: (texts) => texts.map(embedOne) };
}
