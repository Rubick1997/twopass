// Local sentence embeddings (tier C) and the fine-tuned ONNX classifier (tier D), both through transformers.js.
// @huggingface/transformers is a devDependency, loaded only here, so the published CLI does not install it.
// Models are downloaded once into the transformers.js cache; with `offline: true` nothing touches the network.

export const EMBEDDER = 'Xenova/all-MiniLM-L6-v2';

export interface LocalModelOptions {
  /** Refuse to download: the model must already be in the cache or at `localPath`. */
  offline?: boolean;
  /** A folder holding the model in transformers.js layout (config.json, tokenizer.json, onnx/…). */
  localPath?: string;
  cacheDir?: string;
}

async function lib(o: LocalModelOptions) {
  const t = await import('@huggingface/transformers');
  if (o.cacheDir) t.env.cacheDir = o.cacheDir;
  if (o.offline) t.env.allowRemoteModels = false;
  if (o.localPath) {
    t.env.localModelPath = o.localPath;
    t.env.allowLocalModels = true;
  }
  return t;
}

export interface Embedder {
  embed(texts: string[]): Promise<Float32Array[]>;
}

/** Mean-pooled, L2-normalised embeddings, computed in batches. */
export async function loadEmbedder(o: LocalModelOptions & { model?: string; batchSize?: number } = {}): Promise<Embedder> {
  const t = await lib(o);
  const extract = await t.pipeline('feature-extraction', o.model ?? EMBEDDER, { dtype: 'fp32', device: 'cpu' });
  const size = o.batchSize ?? 64;
  return {
    async embed(texts) {
      const out: Float32Array[] = [];
      for (let i = 0; i < texts.length; i += size) {
        const batch = texts.slice(i, i + size);
        const tensor = await extract(batch, { pooling: 'mean', normalize: true });
        const [n, dim] = tensor.dims as [number, number];
        const data = tensor.data as Float32Array;
        for (let r = 0; r < n; r++) out.push(data.slice(r * dim, (r + 1) * dim));
      }
      return out;
    },
  };
}

export interface Classified {
  label: string;
  confidence: number;
}

export interface Classifier {
  classify(texts: string[]): Promise<Classified[]>;
  dtype: string;
}

/**
 * Tier D: a fine-tuned sequence classifier exported by notebooks/kaggle-finetune.ipynb. `model` is a folder name under
 * `localPath` or an HF repo ID; `dtype` 'fp32' | 'fp16' | 'q8' picks onnx/model.onnx, model_fp16.onnx or model_quantized.onnx.
 */
export async function loadClassifier(model: string, dtype: 'fp32' | 'fp16' | 'q8', o: LocalModelOptions = {}): Promise<Classifier> {
  const t = await lib(o);
  const clf = await t.pipeline('text-classification', model, { dtype, device: 'cpu' });
  return {
    dtype,
    async classify(texts) {
      const res = (await clf(texts, { top_k: 1 })) as unknown;
      // One text gives [{label, score}]; several give [[{label, score}], …].
      const rows = (texts.length === 1 ? [res] : res) as Array<Array<{ label: string; score: number }> | { label: string; score: number }>;
      return rows.map((r) => {
        const top = Array.isArray(r) ? r[0]! : r;
        return { label: top.label, confidence: top.score };
      });
    },
  };
}
