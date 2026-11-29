// Prints the part 1 writer's promptHash and the exact request for one distill row. No network.
//
//   node bench/distill/prompt-hash.ts [task file]
//
// Defaults to tasks/banking77.task.ts. Pass a copy of a run's task snapshot (placed in tasks/ so its imports resolve)
// to check that an old run used the same prompt.

import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { loadRows, readIdFile } from '../../src/gate/data.ts';
import { canonicalWriterRequest, promptHash, withWriterSettings, writerRequest } from '../../src/distill/prompt-hash.ts';
import type { TaskDefinition } from '../../src/task.ts';

const taskPath = resolve(process.argv[2] ?? 'tasks/banking77.task.ts');
const task = (await import(pathToFileURL(taskPath).href)).default as TaskDefinition;

const haiku = task.models.writer;
console.log(`task ${taskPath}`);
console.log(`writer as named in the task: ${haiku}`);
console.log(`promptHash (${haiku}):   ${promptHash(task, haiku)}`);
console.log(`promptHash (claude-haiku-5-5): ${promptHash(task, 'claude-haiku-5-5')}`);

// The optional second teacher: Sonnet 5.5 cannot turn reasoning off, so it gets part 1's escalation settings.
const esc = task.writer.escalation;
const sonnetTask = withWriterSettings(task, { maxTokens: esc?.maxTokens ?? 1024, reasoning: esc?.reasoning ?? { effort: 'minimal' } });
console.log(`promptHash (claude-sonnet-5-5, escalation settings): ${promptHash(sonnetTask, 'claude-sonnet-5-5')}`);

const canonical = canonicalWriterRequest(task, 'claude-haiku-5-5') as { system?: string };
console.log(`system prompt: ${canonical.system?.length ?? 0} characters`);

const first = readIdFile('bench/distill/distill-rows.json')[0]!;
const row = loadRows('data/banking77/train.csv', { id: 'id', text: 'text', label: 'label' }, 'id').find((r) => r.id === first)!;
const req = writerRequest(task, 'claude-haiku-5-5', { id: row.id, text: row.text });
const shown = { ...req, system: Array.isArray(req.system) ? req.system.map((b) => ({ ...b, text: `${b.text.slice(0, 120)}… (${b.text.length} chars)` })) : req.system };
console.log(`\nrequest for ${row.id} (Anthropic direct):\n${JSON.stringify(shown, null, 2)}`);
