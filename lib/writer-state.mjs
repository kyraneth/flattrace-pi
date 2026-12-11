// One active process-owned writer, opened on session_start. A replacement
// opens a new run; old runs close after their outstanding spans end or on
// quit. Recorder faults never break session work. The native custom entry
// binds the session to the opened run and never goes to the model.
import { AsyncLocalStorage } from 'node:async_hooks';
import { readFileSync } from 'node:fs';
import { hostname } from 'node:os';
import { resolve } from 'node:path';
import { Writer } from 'flattrace';

const packageJson = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
export const RECORDER_TOOL = 'flattrace-pi';
export const RECORDER_VERSION = packageJson.version;
export const TRACE_ENTRY = 'flattrace-pi/v1';
export const REGISTRY_ABI = 1;

const contextEnv = 'FLATTRACE_TRACEPARENT';
const validId = (id, regex) => typeof id === 'string' && regex.test(id) && !/^0+$/.test(id);
const decimal = value => typeof value === 'string' && /^[0-9]+$/.test(value);

function processFacts(node) {
  let bootId = null, startTicks = null;
  if (process.platform === 'linux') {
    try { bootId = readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim() || null; } catch { /* unavailable */ }
    try {
      // proc_pid_stat(5), field 22; the comm field can contain spaces and ')'.
      const stat = readFileSync('/proc/self/stat', 'utf8');
      const ticks = stat.slice(stat.lastIndexOf(')') + 2).trim().split(/\s+/)[19];
      if (decimal(ticks)) startTicks = ticks;
    } catch { /* unavailable */ }
  }
  return { host: node ?? hostname(), pid: process.pid, bootId, startTicks,
    startedAt: new Date(Date.now() - process.uptime() * 1000).toISOString() };
}

// Native journals are the lineage authority, including off-branch declarations.
// A fork can copy entries from its source: only the destination session's own
// newest declaration counts. A legacy declaration may not carry a root context.
const sessionEntries = manager => manager.getEntries?.() ?? manager.getBranch();
const isDeclaration = (entry, sid) => entry?.type === 'custom' && entry.customType === TRACE_ENTRY
  && entry.data?.sessionId === sid;
export function destinationRun(manager) {
  const sid = manager.getSessionId();
  const data = sessionEntries(manager).findLast(e => isDeclaration(e, sid))?.data;
  if (!validId(data?.trace, /^[0-9a-f]{32}$/) || !validId(data?.run, /^[0-9a-f]{32}$/)) return null;
  const parsed = typeof data.traceparent === 'string' && /^00-([0-9a-f]{32})-([0-9a-f]{16})-[0-9a-f]{2}$/.exec(data.traceparent);
  return { trace: data.trace, run: data.run,
    traceparent: parsed && parsed[1] === data.trace && parsed[2] === data.span && validId(data.span, /^[0-9a-f]{16}$/)
      ? data.traceparent : null };
}

// Level parsing mirrors the writer (flattrace writer levelFromEnv) and SPEC:
// trim Unicode White_Space plus U+001C-U+001F, not U+FEFF. Only ASCII digits
// 0-9 parse as a level; other values fall back to 1 with a run note.
// Unset/empty means 1; 0 means no trace I/O even with FLATTRACE_DIR set.
const levelTrimSpace = '\\p{White_Space}\\x1c-\\x1f';
const levelTrim = new RegExp(`^[${levelTrimSpace}]+|[${levelTrimSpace}]+$`, 'gu');
export function effectiveLevel() {
  const raw = (process.env.FLATTRACE_LEVEL ?? '').replace(levelTrim, '');
  if (!raw) return 1;
  const n = Number(raw);
  if (/^[0-9]+$/.test(raw) && Number.isSafeInteger(n)) return n;
  return 1;
}

function createRecorderState(standby = false) {
  let writer = null;
  let openedPath = null;
  let observedProcess = null;
  let warned = false;
  let closed = false;
  let accepting = true;
  let sessionState = null;
  let runtimeOwner = null;
  let sessionStarts = new WeakSet();
  function activateRuntime(event, owner) {
    // Pi emits one event object to all extension handlers in a runtime.
    if (sessionStarts.has(event)) return false;
    sessionStarts.add(event);
    runtimeOwner = owner;
    return true;
  }
  const ownsRuntime = owner => runtimeOwner === owner;
  const contexts = new AsyncLocalStorage();
  // Envelope host identity: the program that wrote the run. Default is this
  // recorder; a hosting program sets its own name at load through
  // configureHost (lib/registry.mjs), before the writer opens. A second
  // different host is a conflict. Vocabulary ownership stays in
  // data.vocabularies; the envelope tool names the writing program.
  let host = { tool: RECORDER_TOOL, version: RECORDER_VERSION, configured: false };
  // Span ownership: span id -> writer that opened it. Survives rotation so
  // late ends land in the run that opened the span.
  const owners = new Map();
  // Open spans per writer, for drain tracking and unknown ends at quit.
  const open = new Map();
  const track = (w, span) => {
    owners.set(span, w);
    let set = open.get(w);
    if (!set) open.set(w, set = new Set());
    set.add(span);
  };
  const untrack = span => {
    const w = owners.get(span);
    owners.delete(span);
    if (w) {
      const set = open.get(w);
      if (set) {
        set.delete(span);
        if (!set.size) open.delete(w);
      }
    }
    return w;
  };
  // Runs replaced by rotation: still open, taking no new spans, draining.
  const draining = [];
  // Registered vocabularies: canonical path -> {path, tool, version, sha256}.
  const vocabularies = new Map();
  // Run-owned diagnostic dedup survives same-version module re-evaluation.
  // Weak keys let closed writers and their event sets be collected.
  const undeclaredByWriter = new WeakMap();
  const detectors = [];
  const graders = [];

  // One session recorder state slot, not a registry; survives native runtime
  // replacement inside this evaluation lineage. force replaces the slot
  // (session rotation runs in a dead lineage and restarts the state).
  function sessionTraceState(create, force = false) {
    if (force || !sessionState) sessionState = create();
    return sessionState;
  }
  function withTraceContext(parent, fn) {
    if (!writer) return fn();
    return contexts.run({ parent: parent ?? currentSpan(), stack: [] }, fn);
  }
  function activeStack() { return contexts.getStore()?.stack ?? stack; }
  function currentSpan() {
    const local = contexts.getStore();
    const stackParent = activeStack().findLast(span => owners.get(span) === writer);
    if (stackParent) return stackParent;
    if (local?.parent && owners.get(local.parent) === writer) return local.parent;
    return writer?.root ?? null;
  }
  // Latches when initialization was requested but the sink could not be opened
  // (or the inherited context was malformed). Later hooks must not retry the
  // sink: they return null without filesystem I/O. Distinct from off (DIR
  // unset or level 0), which also returns null but is not a failure. Later
  // write faults are already latched inside the writer (best-effort file
  // becomes null after one warned failure); this latch covers the open path.
  let disabled = false;
  const warnOnce = message => {
    if (warned) return;
    warned = true;
    try { console.error(`flattrace-pi: ${message}`); } catch { /* stderr must not break product work */ }
  };

  /** True when this process should trace. Two environment reads; the off switch. No filesystem I/O. */
  function traceEnabled() {
    if (standby || disabled || closed) return false;
    if (!process.env.FLATTRACE_DIR) return false;
    return effectiveLevel() !== 0;
  }

  /** Current run writer (the active run), or null when tracing is off or draining-before-rotation. */
  function currentWriter() {
    return writer;
  }

  const diagnostics = [];
  function flushDiagnostics() {
    if (!writer) return;
    for (const data of diagnostics.splice(0)) {
      try { writer.point('pi.trace.diagnostic', data, writer.root); } catch { /* best effort */ }
    }
  }
  function reportDiagnostic(data) {
    if (!writer && !traceEnabled()) return;
    diagnostics.push(data);
    flushDiagnostics();
  }

  function vocabList() {
    const manifests = new Map();
    for (const { tool, version, sha256: hash } of vocabularies.values()) {
      manifests.set(JSON.stringify([tool, version, hash]), { tool, version, sha256: hash });
    }
    return [...manifests.values()];
  }

  /**
   * Open (or reuse) this run's writer and run. Returns null when off.
   * Session replacement keeps the existing process run only when the session
   * id is unchanged; a changed session id rotates (see rotateTrace).
   * A closed process run cannot be reopened. An initialization failure
   * latches the disabled state so later hooks never touch the sink again.
   */
  function ensureTrace({ sessionId = null, harnessVersion = null, node = null,
    provider = null, model = null, requestedEffort = null, inventory = null, reason = null, previousRun = null, destination = null } = {}) {
    if (writer) return writer;
    if (disabled || closed) return null;
    if (!traceEnabled()) return null;
    const continues = reason === 'startup' || reason === 'resume';
    const links = continues && destination ? [{ relation: 'continues_session', trace: destination.trace, run: destination.run }]
      : reason === 'fork' && previousRun ? [{ relation: 'forked_from', ...previousRun }]
      : reason === 'new' && previousRun ? [{ relation: 'continues_process', ...previousRun }] : null;
    // Only initial startup with no destination declaration may use a caller's
    // inherited context. Rotation must not inherit the previous process trace.
    const scoped = Boolean(destination) || (reason !== 'startup' && reason !== null);
    const saved = process.env[contextEnv];
    let created = null;
    try {
      if (scoped) {
        if (continues && destination?.traceparent) process.env[contextEnv] = destination.traceparent;
        else delete process.env[contextEnv];
      }
      created = Writer.fromEnv(host.tool, host.version, {
        argv: [],
        data: {
          command: 'session',
          sessionId,
          level: effectiveLevel(),
          process: observedProcess ??= Object.freeze(processFacts(node)),
          vocabularies: vocabList(),
          env: {
            'harness.name': 'pi',
            'harness.version': harnessVersion,
            'host.name': node,
            'gen_ai.provider.name': provider,
            'gen_ai.request.model': model,
            'model.requested_effort': requestedEffort,
            ...(reason ? { 'session.start_reason': reason } : {}),
          },
          ...(inventory ? { inventory } : {}),
          ...(links ? { links } : {}),
        },
      });
    } catch (error) {
      // Product work continues without tracing: a malformed inherited
      // context or an unavailable sink latches this run disabled (warn once).
      // Later hooks return null without touching the sink again.
      disabled = true;
      warnOnce(`tracing disabled: ${error.message}`);
      return null;
    } finally {
      if (scoped) {
        if (saved === undefined) delete process.env[contextEnv];
        else process.env[contextEnv] = saved;
      }
    }
    if (!created) {
      // Writer.fromEnv returns null when off (level 0 / no DIR) or when the
      // sink could not be opened. traceEnabled() was true above, so null here
      // means the sink failed: warn once and latch disabled instead of
      // retrying every hook.
      if (!traceEnabled()) return null;
      disabled = true;
      warnOnce('tracing disabled: sink unavailable');
      return null;
    }
    writer = created;
    // Resolve a relative sink name in the same cwd as the actual open.
    // This captures its name, not identity; only openedFileIdentity proves that.
    openedPath = resolve(created.path);
    accepting = true;
    if (continues && destination && !destination.traceparent) reportDiagnostic({
      code: 'destination_context_unavailable', previousRun: destination.run,
    });
    flushDiagnostics();
    return writer;
  }

  /**
   * Rotate to a new run file for a new session. The old run takes no new
   * spans; its still-open spans keep their real ends when observed. Returns
   * the new writer, or null when tracing is off. The old writer stays open
   * (draining) until its open set empties or the process quits.
   */
  function rotateTrace({ sessionId = null, previousSessionId = null, harnessVersion = null,
    node = null, provider = null, model = null, requestedEffort = null, inventory = null, reason = 'new', destination = null } = {}) {
    const previous = writer;
    const previousRun = previous ? { trace: previous.trace, run: previous.run } : null;
    if (previous) {
      writer = null;
      // Late async work keeps explicit ownership. A run with nothing left to
      // drain closes now, rather than holding an unused fd until process quit.
      clearTraceContext();
      if (open.has(previous)) draining.push(previous);
      else closeRun(previous, 'ok', { drained: true });
    }
    const next = ensureTrace({ sessionId, harnessVersion, node, provider, model,
      requestedEffort, inventory, reason, previousRun, destination });
    if (next && previousRun) {
      // Run start already flushed with data.links above (never rewritten).
      // The bind point observes the same session change for readers.
      try {
        next.point('pi.session.bind', { sessionId, previousSessionId, reason: reason ?? null,
          runLinked: reason === 'resume' ? Boolean(destination) : reason === 'new' || reason === 'fork' }, next.root);
      } catch { /* best effort; rotation itself already succeeded */ }
    }
    return { writer: next, previous, previousRun };
  }

  /** Forget this run's writer (tests only). Never called on a live session. Clears latched state. */
  function resetTrace() {
    host = { tool: RECORDER_TOOL, version: RECORDER_VERSION, configured: false };
    for (const w of [writer, ...draining]) {
      try { w?.detach(); } catch { /* test cleanup */ }
    }
    writer = null;
    draining.length = 0;
    stack.length = 0;
    diagnostics.length = 0;
    openedPath = null;
    observedProcess = null;
    disabled = false;
    closed = false;
    warned = false;
    accepting = true;
    sessionState = null;
    runtimeOwner = null;
    sessionStarts = new WeakSet();
    owners.clear();
    open.clear();
    vocabularies.clear();
    detectors.length = 0;
    graders.length = 0;
    contexts.disable();
  }

  /** The spans enclosing the current synchronous hook, innermost last. Sync only. */
  const stack = [];

  // A replaced extension runtime loses its context, not its unfinished evidence.
  // New session work must not become a child of the abandoned runtime's last span.
  function clearTraceContext() { stack.length = 0; }

  /**
   * Open a hook span; pair with endSpan. Without an explicit parent it pushes
   * the synchronous context stack. An explicit parent creates a detached span:
   * parallel async tool/model lifetimes must never become sibling parents.
   * Null when off, when the active run is draining, or when the sink refused.
   * A draining run takes no new spans: returns null without touching any sink.
   */
  function startSpan(event, data = {}, parent = undefined) {
    if (traceEnabled() !== true || !writer || !accepting) return null;
    try {
      // The ambient parent may belong to a replaced writer (rotation keeps
      // the old run open while its runtime is gone). A span for the active
      // writer never silently parents to a foreign run: fall back to root.
      let ambient = parent ?? currentSpan();
      if (ambient !== null && ambient !== undefined && ambient !== writer.root && owners.get(ambient) !== writer) {
        ambient = writer.root;
      }
      const span = writer.start(event, data, ambient ?? currentSpan());
      track(writer, span);
      if (parent === undefined) activeStack().push(span);
      return span;
    } catch (error) {
      warnOnce(`hook span '${event}' not started: ${error.message}`);
      return null;
    }
  }

  /** Close a span opened by startSpan. An end fault leaves it unfinished. Routes to the owning writer across rotation. */
  function endSpan(span, outcome, data = {}, error = undefined) {
    if (span === null || span === undefined) return;
    const active = activeStack();
    const index = active.lastIndexOf(span);
    if (index !== -1) active.splice(index, 1);
    const owner = owners.get(span);
    if (!owner) return;
    try {
      let took;
      if (error === undefined) took = owner.end(span, outcome, data);
      else {
        // Error prose may contain request/result bodies or credentials. Keep
        // only stable local kinds and this recorder's declared metadata.
        const name = error?.name;
        const kinds = ['Error', 'TypeError', 'RangeError', 'SyntaxError', 'ReferenceError', 'URIError', 'EvalError',
          'AggregateError', 'AbortError', 'TimeoutError', 'provider.error', 'http.client_error', 'http.server_error',
          'tool.error', 'compaction.error', 'detector.error'];
        took = owner.end(span, outcome, data, { kind: kinds.includes(name) ? name : 'extension.error',
          message: 'Error reported; prose deliberately excluded.' });
      }
      untrack(span);
      // A drained run whose last open span just ended can now close.
      const di = draining.indexOf(owner);
      if (di !== -1 && !open.has(owner)) {
        draining.splice(di, 1);
        closeRun(owner, 'ok', { drained: true });
      }
      return took;
    } catch (warnError) {
      warnOnce(`hook span not ended: ${warnError.message}`);
    }
  }

  /**
   * Run fn inside a hook span. When off (or on any tracing fault) fn still
   * runs and its value/throw passes through unchanged; tracing never breaks
   * product work.
   */
  function measure(event, data, fn) {
    if (typeof fn !== 'function') throw new TypeError('measure needs a function');
    const span = startSpan(event, data);
    if (span === null) return fn();
    try {
      const value = fn();
      endSpan(span, 'ok');
      return value;
    } catch (error) {
      endSpan(span, 'error', {}, error);
      throw error;
    }
  }

  /** Emit a point on the innermost hook span (or the run root). Null when off. */
  function tracePoint(event, data = {}) {
    if (traceEnabled() !== true || !writer) return null;
    try {
      writer.point(event, data, currentSpan());
      return true;
    } catch (error) {
      warnOnce(`point '${event}' dropped: ${error.message}`);
      return null;
    }
  }

  /** W3C traceparent for the innermost hook span (or the root). Null when off. */
  function traceparent() {
    if (traceEnabled() !== true || !writer) return null;
    try {
      return writer.traceparent(currentSpan());
    } catch (error) {
      warnOnce(`traceparent unavailable: ${error.message}`);
      return null;
    }
  }

  /**
   * Child-process environment: inherits FLATTRACE_DIR/FLATTRACE_LEVEL and
   * carries FLATTRACE_TRACEPARENT. A child created with this env parents its
   * run to the passed span. Null when tracing is off.
   */
  function childEnv() {
    const parent = traceparent();
    if (!parent) return null;
    return { ...process.env, FLATTRACE_TRACEPARENT: parent };
  }

  /**
   * Record this run's trace/run ids as a native custom entry (journal fact,
   * never sent to the model). Skips when off or already recorded for this run.
   */
  function recordTraceIds(pi, ctx) {
    if (traceEnabled() !== true || !writer) return null;
    const run = writer.run, trace = writer.trace, sessionId = ctx.sessionManager.getSessionId();
    if (sessionEntries(ctx.sessionManager).some(e => isDeclaration(e, sessionId) && e.data.run === run)) return null;
    // Only the writer's descriptor observation can prove which file opened.
    // Never recover it by stat'ing the (replaceable) name in the filesystem.
    const identity = writer.openedFileIdentity;
    const fileIdentity = decimal(identity?.dev) && decimal(identity?.ino) ? { dev: identity.dev, ino: identity.ino } : null;
    if (!fileIdentity) reportDiagnostic({ code: 'opened_file_identity_unavailable' });
    const declaration = { trace, run, path: openedPath, fileIdentity, level: writer.level,
      span: writer.root, traceparent: writer.traceparent(writer.root), process: observedProcess,
      sessionId, tool: RECORDER_TOOL, at: new Date().toISOString() };
    pi.appendEntry(TRACE_ENTRY, declaration);
    return declaration;
  }

  function closeRun(w, outcome, data) {
    try { w.close(outcome, data); return true; }
    catch (error) {
      // Failure cannot be turned into a clean run end. Relinquish only the
      // sink and leave the incomplete evidence as observed.
      try { w.detach(); } catch { /* close remains unproved */ }
      warnOnce(`run left unfinished: ${error.message}`);
      return false;
    }
  }

  /** Close the active/draining runs. At quit, unobserved completions end unknown. */
  function shutdownTrace(outcome = 'ok', data = {}, finishOpen = false) {
    closed = true;
    accepting = false;
    const active = writer;
    const writers = [...new Set([active, ...draining].filter(Boolean))];
    writer = null;
    draining.length = 0;
    stack.length = 0;
    let first = null;
    for (const w of writers) {
      let unknownAtQuit = 0;
      if (finishOpen) {
        for (const span of [...(open.get(w) ?? [])].reverse()) {
          try { w.end(span, 'unknown', { atQuit: true }); unknownAtQuit++; } catch { /* stays unfinished */ }
          untrack(span);
        }
      }
      const endData = w === active ? data : { drained: true, closedAt: 'shutdown' };
      if (closeRun(w, w === active ? outcome : 'ok', finishOpen ? { ...endData, unknownAtQuit } : endData)) {
        first ??= { trace: w.trace, run: w.run, path: w.path };
      }
    }
    owners.clear();
    open.clear();
    return first;
  }

  /** The envelope host identity in force: {tool, version, configured}. */
  function hostConfig() { return { ...host }; }

  /** Set the envelope host identity (configureHost validates the phase). */
  function setHostConfig(tool, toolVersion) {
    host = { tool, version: toolVersion, configured: true };
  }

  /**
   * Run fn with an explicit span as the async parent. Spans opened inside
   * see it through currentSpan; the ambient synchronous stack is untouched.
   */
  function runInSpanContext(span, fn) {
    if (typeof fn !== 'function') throw new TypeError('flattrace-pi: runInSpanContext needs a function');
    return contexts.run({ parent: span ?? currentSpan(), stack: [] }, fn);
  }

  /** True when span is a live span opened through this recorder. */
  function ownsSpan(span) { return owners.has(span); }

  return { effectiveLevel, traceEnabled, currentWriter, ensureTrace, rotateTrace,
    resetTrace, sessionTraceState, activateRuntime, ownsRuntime, withTraceContext, currentSpan, clearTraceContext,
    startSpan, endSpan, measure, tracePoint, traceparent, childEnv, recordTraceIds,
    shutdownTrace, vocabularies, detectors, graders, vocabList, hostConfig, setHostConfig,
    runInSpanContext, ownsSpan, undeclaredByWriter, reportDiagnostic,
    spanHandleBrand: Symbol('flattrace-pi.span'),
    setAccepting: value => { accepting = value; } };
}

const slot = Symbol.for('flattrace.pi.process');
// A second evaluation of this version reuses state. An incompatible copy
// cannot replace the incumbent, its hooks or its public handle. Only an
// incumbent that supports the diagnostic vocabulary can record this point.
const existing = globalThis[slot];
export const ownsRecorderSlot = !existing || (existing.abi === REGISTRY_ABI &&
  existing.tool === RECORDER_TOOL && existing.version === RECORDER_VERSION && typeof existing.state?.reportDiagnostic === 'function');
if (!ownsRecorderSlot) {
  const data = { code: 'recorder_conflict', activeVersion: existing.version ?? null, refusedVersion: RECORDER_VERSION };
  try { existing.state?.reportDiagnostic?.(data); } catch { /* no compatible diagnostic sink */ }
  try { console.error(`flattrace-pi: recorder ${data.activeVersion ?? 'unknown'} already owns this process; refusing ${RECORDER_VERSION}. No second writer opened.`); }
  catch { /* stderr must not interrupt Pi */ }
}
const shared = ownsRecorderSlot
  ? globalThis[slot] ??= { abi: REGISTRY_ABI, tool: RECORDER_TOOL, version: RECORDER_VERSION, state: createRecorderState() }
  : { state: createRecorderState(true) };

export const { traceEnabled, currentWriter, ensureTrace, rotateTrace,
  resetTrace, sessionTraceState, activateRuntime, ownsRuntime, withTraceContext, currentSpan, clearTraceContext,
  startSpan, endSpan, measure, tracePoint, traceparent, childEnv, recordTraceIds,
  shutdownTrace, vocabularies, detectors, graders, vocabList, hostConfig, setHostConfig,
  runInSpanContext, ownsSpan, undeclaredByWriter, setAccepting, reportDiagnostic, spanHandleBrand } = shared.state;
export const recorderSlot = shared;
