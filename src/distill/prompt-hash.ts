import { createHash } from 'node:crypto';
import { toMessagesParams } from '../batch/anthropic.ts';
import { toAnthropicId } from '../batch/route.ts';
import { replay } from '../ledger.ts';
import { writerBody } from '../pipeline.ts';
import type { TaskDefinition } from '../task.ts';

// promptHash: one ID for "this model answering with this exact writer prompt and these settings".
//
// It is the SHA-256 of the round-1 writer request in Anthropic Messages form, built by the same code the pipeline
// uses (writerBody → toMessagesParams), with two things taken out:
//   - the row itself: the user message keeps the template ("Message: {{text}}"), not a rendered row;
//   - cache_control on the system prompt: caching changes the bill, not the request the model answers.
// What is left is the system prompt (which holds the label list), the user template, the answer schema (which holds
// the label list again), max_tokens, thinking / effort and the model. The model is the Anthropic ID, so the same
// model reached through OpenRouter (`anthropic/claude-haiku-5.5:batch`) and directly (`claude-haiku-5-5`) hashes the
// same; the provider is recorded on every cached answer instead.

export interface WriterOverrides {
  /** Replaces writer.maxTokens (a teacher that cannot turn reasoning off needs room). */
  maxTokens?: number;
  /** Replaces writer.reasoning. */
  reasoning?: TaskDefinition['writer']['reasoning'];
}

/** The task with the writer settings a given teacher needs. Prompt, schema and labels are untouched. */
export function withWriterSettings(task: TaskDefinition, o: WriterOverrides = {}): TaskDefinition {
  return {
    ...task,
    writer: {
      ...task.writer,
      ...(o.maxTokens !== undefined ? { maxTokens: o.maxTokens } : {}),
      ...(o.reasoning !== undefined ? { reasoning: o.reasoning } : {}),
    },
  };
}

/** The round-1 writer request for one row, exactly as the Anthropic route sends it. */
export function writerRequest(task: TaskDefinition, model: string, row: Record<string, string>) {
  const rowId = (task.idColumn ? row[task.idColumn] : undefined) ?? 'row';
  return toMessagesParams(toAnthropicId(model), writerBody(task, row, 1, replay([]), rowId, 'normal'));
}

/** The request with the row left as the template and caching markers removed. */
export function canonicalWriterRequest(task: TaskDefinition, model: string) {
  const placeholders = Object.fromEntries([...task.writer.promptTemplate.matchAll(/\{\{(\w+)\}\}/g)].map((m) => [m[1]!, `{{${m[1]}}}`]));
  const params = { ...writerRequest(task, model, placeholders) } as unknown as Record<string, unknown>;
  if (Array.isArray(params.system)) {
    params.system = (params.system as Array<{ type: string; text: string }>).map((b) => b.text).join('\n\n');
  }
  return params;
}

export function promptHash(task: TaskDefinition, model: string): string {
  return createHash('sha256').update(stableJson(canonicalWriterRequest(task, model))).digest('hex');
}

/** JSON with object keys sorted at every level, so key order never changes the hash. */
export function stableJson(value: unknown): string {
  return JSON.stringify(value, (_k, v: unknown) =>
    v && typeof v === 'object' && !Array.isArray(v) ? Object.fromEntries(Object.entries(v as Record<string, unknown>).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) : v,
  );
}

/**
 * The decision-model counterpart of promptHash: the triage question (instructions and every option, so the label
 * list) and the model. A decision model's answer depends on nothing else.
 */
export function decisionHash(task: TaskDefinition, model: string): string {
  if (!task.triage) throw new Error(`Task "${task.name}" has no triage question`);
  return createHash('sha256').update(stableJson({ model, question: task.triage.question })).digest('hex');
}
