import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

test('pre-load and pre-open queues both drain, through the public registration rules', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'pi-pending-'));
  const { ...savedEnv } = process.env;
  const key = Symbol.for('flattrace.pi.pending');
  t.after(() => { delete globalThis[key]; process.env = savedEnv; rmSync(dir, { recursive: true, force: true }); });
  process.env.FLATTRACE_DIR = dir;
  for (const k of ['FLATTRACE_LEVEL', 'FLATTRACE_TRACEPARENT']) delete process.env[k];
  assert.equal(globalThis.__flattrace_pi, undefined);
  const queue = globalThis[key] = [
    { kind: 'host', tool: 'queue-fixture', toolVersion: '1' },
    { kind: 'invalid' },
    { kind: 'vocabulary', path: fileURLToPath(new URL('../proof/second-ext/events.json', import.meta.url)) },
    { kind: 'grader', entry: { name: 'g', version: '1', kind: 'code', run: () => ({ score: 1 }) } },
  ];
  assert.deepEqual(readdirSync(dir), [], 'queue is inert before recorder import');
  const { default: load } = await import('../extensions/flattrace-pi.js');
  const { currentWriter, detectors, graders } = await import('../lib/writer-state.mjs');
  const { harness } = await import('./harness.mjs');
  assert.equal(queue.length, 0, 'module drain consumes the original queue, including invalid records');
  assert.deepEqual(graders.map(g => g.name), ['g']);
  assert.equal(currentWriter(), null);
  const h = harness();
  load(h.api);
  queue.push({ kind: 'detector', entry: { name: 'd', version: '1', kind: 'code', run: () => ({ labels: [] }) } });
  await h.emit('session_start', { reason: 'startup' });
  assert.equal(queue.length, 0);
  assert.deepEqual(detectors.map(d => d.name), ['d']);
  const path = currentWriter().path;
  await h.emit('session_shutdown', { reason: 'quit' });
  const rows = readFileSync(path, 'utf8').trim().split('\n').map(JSON.parse);
  assert.equal(rows[0].tool, 'queue-fixture');
  assert.ok(rows[0].data.vocabularies.some(v => v.tool === 'proof-second'));
  assert.equal(rows.filter(r => r.event === 'pi.trace.diagnostic' && r.data.code === 'pending_registration_refused').length, 1);
});
