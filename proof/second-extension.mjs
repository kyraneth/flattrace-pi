// Load-order, public span context, and child propagation fixture. No import
// from the recorder: the only contract is its public process handle/queue.
import { spawnSync } from 'node:child_process';

export default function (pi) {
  const atLoad = globalThis.__flattrace_pi;
  const host = { tool: 'proof-host', toolVersion: '0.1.0' };
  const path = process.env.PROOF_SECOND_VOCAB;
  const detector = { name: 'proof-second-shape', version: '0.1.0', kind: 'code',
    run: () => ({ labels: [{ label: 'proof-second-saw-turn', probability: null }] }) };
  if (atLoad) {
    atLoad.configureHost(host);
    atLoad.registerVocabulary(path);
    atLoad.registerDetector(detector);
  } else {
    (globalThis[Symbol.for('flattrace.pi.pending')] ??= []).push(
      { kind: 'host', ...host }, { kind: 'vocabulary', path }, { kind: 'detector', entry: detector });
  }
  pi.on('agent_settled', async () => {
    const registry = globalThis.__flattrace_pi;
    if (!registry) return;
    registry.emitPoint('proofsecond.note', { where: atLoad ? 'handle_at_load' : 'queued_before_recorder' });
    await registry.withSpan('proofsecond.outer', { where: 'agent_settled' }, async () => {
      const { promise: bothEntered, resolve } = Promise.withResolvers();
      let entered = 0;
      await Promise.all(['nested', 'parallel'].map(where => registry.withSpan('proofsecond.inner', { where }, async span => {
        if (++entered === 2) resolve();
        await bothEntered;
        if (registry.currentSpan()?.span !== span?.span) throw new Error('proof-second: sibling context crossed');
        registry.emitPoint('proofsecond.note', { where: `withSpan-${where}` });
        if (where === 'nested' && registry.currentRun() && !globalThis.__proof_second_child_spawned) {
          const childScript = process.env.PROOF_CHILD_SCRIPT;
          const traceparent = registry.currentTraceparent();
          if (childScript && traceparent) {
            globalThis.__proof_second_child_spawned = true;
            const child = spawnSync(process.execPath, [childScript], {
              env: { ...process.env, FLATTRACE_TRACEPARENT: traceparent },
              stdio: ['ignore', 'pipe', 'inherit'],
            });
            if (child.status !== 0) throw new Error(`proof-second: child run failed: status=${child.status}`);
          }
        }
        return 'ok';
      })));
      return 'ok';
    });
  });
}
