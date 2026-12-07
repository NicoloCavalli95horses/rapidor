/**
 * Warms the two @huggingface/transformers model caches (~2 GB, downloaded into
 * node_modules/@huggingface/transformers/.cache). Without this they are fetched lazily on the
 * first analysis, so an offline machine — or a Hugging Face outage — breaks a run mid-crawl
 * instead of at install time. Keep the model ids and the pipeline tasks identical to the two
 * call sites, otherwise a different dtype variant is cached and the run downloads anyway.
 */
import { pipeline } from '@huggingface/transformers';

const MODELS: ReadonlyArray<{ task: 'feature-extraction' | 'zero-shot-classification'; model: string; usedBy: string }> = [
  { task: 'feature-extraction', model: 'Xenova/all-MiniLM-L6-v2', usedBy: 'src/analysis/authzClassifier.ts' },
  { task: 'zero-shot-classification', model: 'Xenova/bart-large-mnli', usedBy: 'src/analysis/entitlementPolarity.ts' },
];

async function main(): Promise<void> {
  for (const { task, model, usedBy } of MODELS) {
    console.log(`[prefetch] ${model} (${task}) — used by ${usedBy}`);
    await pipeline(task, model);
    console.log(`[prefetch] ${model}: cached`);
  }
  console.log('[prefetch] all models cached');
}

main().catch((err: unknown) => {
  console.error('[prefetch] failed:', err);
  process.exit(1);
});
