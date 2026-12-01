import { randomBytes, randomUUID, createHash } from 'node:crypto';

const key = token => createHash('sha256').update(token).digest('hex');
const READS = new Set(['browser_snapshot', 'browser_take_screenshot', 'browser_find']);
const WRITES = new Set(['browser_navigate', 'browser_navigate_back', 'browser_click',
  'browser_type', 'browser_fill_form', 'browser_select_option', 'browser_press_key',
  'browser_evaluate', 'browser_attach_approved_pdf']);
const PAGE_TOOLS = new Set([...READS, ...WRITES, 'browser_inspect_file_input']);
const uuid = value => /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(value || '');

class Gate extends Error {
  constructor(status, message, completion = 'not-dispatched') {
    super(message); Object.assign(this, { status, completion });
  }
}

const result = data => ({ content: [{ type: 'text', text: JSON.stringify(data) }], structuredContent: data });
const reject = (status, message, completion = 'not-dispatched') => {
  const data = { status, completion, actionPerformed: completion === 'unknown' ? null : false,
    retryable: false, message };
  return { ...result(data), isError: true };
};

/**
 * Staged central routing boundary. The driver must address exact tabs directly,
 * verify the hidden owned window, and must NEVER use a shared current tab.
 * This is task isolation inside one owner's Chrome Default, not separate logins.
 */
export function createTaskRouter({ driver, now = Date.now, idleMs = 2 * 60 * 60 * 1000,
  maxTasks = 128, maxPages = 32, maxQueued = 128 } = {}) {
  if (!driver?.createPage || !driver?.run || !driver?.closePage || !driver?.generation)
    throw new TypeError('An explicit-tab driver is required.');
  const tasks = new Map(), starts = new Map(), profilePauses = new Map();
  let queue = Promise.resolve(), queued = 0, manual = null;
  const fail = (status, message, completion) => { throw new Gate(status, message, completion); };
  const invalidateObservations = () => {
    for (const task of tasks.values()) for (const page of task.pages.values()) {
      page.observationId = null;
      if (page.state === 'observed') page.state = 'needs-snapshot';
    }
  };

  function taskFor(args, { allowExpired = false, allowEnded = false } = {}) {
    if (!/^[a-f0-9]{64}$/.test(args.taskToken || '')) fail('task-required', 'Begin a browser task and provide its taskToken on every call.');
    const task = tasks.get(key(args.taskToken));
    if (!task) fail('unknown-task', 'This task token is unknown. No existing tab was adopted.');
    if (task.ended && !allowEnded) fail('task-ended', 'This task ended; its token cannot be reused.');
    task.expired ||= now() - task.touched >= idleMs;
    if (task.expired && !allowExpired) fail('task-expired', 'The task expired. Its tabs were preserved; end it explicitly or recover it through the owner.');
    if (!task.expired) task.touched = now();
    return task;
  }

  function pageFor(task, pageId) {
    const page = task.pages.get(pageId);
    if (!page || page.closed) fail('page-not-owned', 'This task does not own that page.');
    return page;
  }

  async function verifyGeneration(page, dispatched = false) {
    if (page.generation !== await driver.generation()) {
      page.observationId = null; page.state = 'orphaned';
      fail('page-rebind-required', 'The browser generation changed. Preserve the old tab; owner recovery must verify its identity before reuse.', dispatched ? 'unknown' : 'not-dispatched');
    }
  }

  function checkRefs(page, args) {
    const targets = [args.target, ...(args.fields || []).map(field => field.target)].filter(Boolean);
    for (const target of targets) {
      if (/^d[a-f0-9]+e\d+$/.test(target) && !page.refs.has(target))
        fail('stale-reference', 'The element reference is not from this page\'s latest snapshot.');
    }
  }

  function mustObserve(page, args) {
    if (page.state === 'uncertain') fail('outcome-unknown', 'A prior operation has no confirmed completion. Wait for its completion receipt; do not replay it.', 'unknown');
    if (!page.observationId || args.observationId !== page.observationId)
      fail('fresh-snapshot-required', 'Read a new snapshot of this exact page before acting.');
    checkRefs(page, args);
  }

  async function closePage(task, page) {
    await verifyGeneration(page);
    // Mark before dispatch. An uncertain close is never retried automatically.
    page.state = 'uncertain'; page.observationId = null;
    try { await driver.closePage(page.tabId, { generation: page.generation }); }
    catch { fail('outcome-unknown', 'Page close has an unknown outcome; verify it before another close.', 'unknown'); }
    page.closed = true; task.pages.delete(page.id);
  }

  async function dispatch(name, args, signal) {
    if (signal?.aborted) fail('canceled', 'The request was canceled before dispatch.');
    if (name === 'browser_task_begin') {
      if (!uuid(args.requestId)) fail('invalid-request', 'Use a random UUID requestId for idempotent task creation.');
      if (typeof args.label !== 'string' || !args.label.trim() || args.label.length > 120)
        fail('invalid-request', 'Provide a short task label.');
      const prior = starts.get(args.requestId);
      if (prior) {
        const task = tasks.get(key(prior));
        if (task.ended || task.expired || now() - task.touched >= idleMs) fail('task-ended', 'This creation request belongs to a retired task; use a new requestId.');
        if (task.label !== args.label.trim()) fail('request-id-conflict', 'Use a new requestId for a different task.');
        return result({ taskToken: prior, taskId: task.id, label: task.label });
      }
      if (tasks.size >= maxTasks) fail('task-capacity', 'Task registry is full. Owner cleanup is required; no tab will be evicted.');
      const taskToken = randomBytes(32).toString('hex');
      const task = { id: randomUUID(), label: args.label.trim(), touched: now(), ended: false, pages: new Map(), creationRequests: new Map() };
      tasks.set(key(taskToken), task); starts.set(args.requestId, taskToken);
      return result({ taskToken, taskId: task.id, label: task.label });
    }

    const ending = name === 'browser_task_end', status = name === 'browser_task_status';
    const task = taskFor(args, { allowExpired: ending || status, allowEnded: ending || status });
    if (status) return result({ taskId: task.id, label: task.label, ended: task.ended,
      pages: [...task.pages.values()].map(p => ({ pageId: p.id, state: p.state, needsSnapshot: !p.observationId })) });
    if (profilePauses.size) fail('profile-paused', 'The owner is changing the shared browser session. Automated page work is paused.');
    if (manual && name !== 'browser_captcha_handoff_status') fail('manual-control-active', 'Manual browser control is active. All automated page work is paused.');
    if (ending) {
      if (task.ended) return result({ ended: true, closedPages: 0 });
      if ([...task.pages.values()].some(p => p.state === 'uncertain')) fail('outcome-unknown', 'Resolve this task\'s uncertain operation before closing its pages.', 'unknown');
      let closedPages = 0;
      for (const page of [...task.pages.values()]) { await closePage(task, page); closedPages++; }
      task.ended = true;
      return result({ ended: true, closedPages });
    }
    if (name === 'browser_tabs' && args.action === 'list') return result({ pages: [...task.pages.values()].map(p => ({ pageId: p.id, state: p.state })) });
    if (name === 'browser_tabs' && args.action === 'new') {
      if (!uuid(args.requestId)) fail('invalid-request', 'Page creation needs a random UUID requestId. Reuse it if its reply is lost.');
      const priorId = task.creationRequests.get(args.requestId);
      if (priorId) {
        const prior = task.pages.get(priorId);
        if (!prior) fail('request-retired', 'That page creation request was already closed. Use a new requestId for a new page.');
        if (prior.state === 'uncertain') fail('outcome-unknown', 'The original creation is unresolved; no replacement was created.', 'unknown');
        await verifyGeneration(prior);
        return result({ pageId: prior.id, needsSnapshot: !prior.observationId });
      }
      if (task.pages.size >= maxPages) fail('page-capacity', 'This task reached its page limit; no page was closed.');
      if (task.creationRequests.size >= maxPages * 8) fail('request-capacity', 'Start a new task for additional pages. All existing pages were preserved.');
      let url = args.url;
      try { if (driver.validateUrl) url = driver.validateUrl(url); }
      catch { fail('invalid-url', 'Use an HTTP(S) page URL without embedded credentials.'); }
      const generation = await driver.generation();
      const page = { id: randomUUID(), generation, tabId: null, observationId: null,
        refs: new Set(), state: 'new', closed: false };
      // Reserve the page first: a lost creation reply is a quarantined page,
      // never permission to create a replacement automatically.
      task.pages.set(page.id, page);
      task.creationRequests.set(args.requestId, page.id);
      try {
        page.tabId = await driver.createPage(url, { generation });
        if (!Number.isSafeInteger(page.tabId) || page.tabId <= 0) throw new Error('Invalid created-tab identity.');
      }
      catch { page.state = 'uncertain'; fail('outcome-unknown', 'Page creation has an unknown outcome; owner reconciliation is required.', 'unknown'); }
      await verifyGeneration(page, true);
      return result({ pageId: page.id, needsSnapshot: true });
    }

    if (!PAGE_TOOLS.has(name) && !['browser_close', 'browser_tabs', 'browser_captcha_handoff', 'browser_captcha_handoff_status'].includes(name))
      fail('unsupported-tool', 'This tool has no task-scoped adapter; no action was dispatched.');
    const page = pageFor(task, args.pageId);
    await verifyGeneration(page);
    if (name === 'browser_close' || (name === 'browser_tabs' && args.action === 'close')) {
      if (page.state === 'uncertain') fail('outcome-unknown', 'Verify the prior outcome before closing this page.', 'unknown');
      await closePage(task, page); return result({ pageId: page.id, closed: true });
    }
    if (name === 'browser_tabs') fail('explicit-page-required', 'Use pageId on each operation; there is no shared current-tab selection.');
    if (name === 'browser_captcha_handoff_status') {
      if (!manual || manual.taskId !== task.id || manual.pageId !== page.id)
        fail('handoff-not-owned', 'This task does not own the active handoff.');
      const value = await driver.run(name, page.tabId, { waitSeconds: args.waitSeconds }, { generation: page.generation });
      if (value.active === false) { manual = null; invalidateObservations(); page.state = 'needs-snapshot'; }
      return result({ pageId: page.id, ...value });
    }
    if (name === 'browser_captcha_handoff') {
      if (driver.manualHandoff === false) fail('handoff-unavailable', 'This host cannot show a single task page for manual control. Its tabs remain hidden.');
      mustObserve(page, args);
      // Reserve the profile-wide gate BEFORE a potentially uncertain dispatch.
      manual = { taskId: task.id, pageId: page.id };
      invalidateObservations();
      try { return result({ pageId: page.id, ...await driver.run(name, page.tabId, { reason: args.reason }, { generation: page.generation }) }); }
      catch { page.state = 'uncertain'; fail('outcome-unknown', 'Manual handoff has an unknown outcome. Keep the profile paused and check its owner status.', 'unknown'); }
    }
    if (name === 'browser_snapshot') {
      if (page.state === 'uncertain') fail('outcome-unknown', 'Wait for the prior command\'s late completion receipt before taking a recovery snapshot.', 'unknown');
      checkRefs(page, args);
      page.observationId = null; page.refs.clear();
      let value;
      try { value = await driver.run(name, page.tabId, { target: args.target, depth: args.depth, boxes: args.boxes }, { generation: page.generation }); }
      catch { fail('snapshot-unavailable', 'The page observation failed; take a new snapshot before acting.'); }
      const top = value?.frames?.find(f => f.frameId === 0);
      if (!top || top.error || !Array.isArray(top.lines) || !top.lines.every(l => typeof l === 'string'))
        fail('snapshot-unavailable', 'The main page snapshot is unavailable; no action is authorized.');
      await verifyGeneration(page);
      for (const frame of value.frames) for (const line of Array.isArray(frame.lines) ? frame.lines.filter(l => typeof l === 'string') : [])
        for (const match of line.matchAll(/\[ref=(d[a-f0-9]+e\d+)\]/g)) page.refs.add(match[1]);
      page.observationId = randomUUID(); page.state = 'observed';
      return result({ pageId: page.id, observationId: page.observationId, snapshot: value });
    }

    mustObserve(page, args);
    const { taskToken, pageId, observationId, ...payload } = args;
    if (name === 'browser_navigate' && driver.validateUrl) {
      try { payload.url = driver.validateUrl(payload.url); }
      catch { fail('invalid-url', 'Use an HTTP(S) page URL without embedded credentials.'); }
    }
    const writing = WRITES.has(name);
    const operationId = writing ? randomUUID() : null;
    if (writing) { page.observationId = null; page.state = 'in-flight'; page.pendingOperation = operationId; }
    try {
      const value = await driver.run(name, page.tabId, payload, { operationId, generation: page.generation });
      if (value?.isError) {
        if (writing) { page.state = 'uncertain'; fail('outcome-unknown', 'The operation returned an error after dispatch. Verify its completion; do not replay it.', 'unknown'); }
        fail('page-operation-failed', 'The page observation failed.');
      }
      await verifyGeneration(page, writing);
      if (writing) { page.state = 'needs-snapshot'; page.pendingOperation = null; }
      if (name === 'browser_take_screenshot' && typeof value?.data === 'string' &&
          ['image/png', 'image/jpeg', 'image/webp'].includes(value.mimeType)) {
        const { data, mimeType, ...metadata } = value;
        const reply = result({ pageId: page.id, needsSnapshot: false, result: metadata });
        reply.content.unshift({ type: 'image', data, mimeType });
        return reply;
      }
      return result({ pageId: page.id, needsSnapshot: writing, result: value });
    } catch (error) {
      if (error instanceof Gate) throw error;
      if (writing) { page.state = 'uncertain'; fail('outcome-unknown', 'The dispatched operation has an unknown outcome and was not retried.', 'unknown'); }
      fail('page-operation-failed', 'The page observation failed.');
    }
  }

  return {
    // Internal manager hooks, not callable MCP tools. Each pause owns its
    // release ID, so one completed flow cannot release a different pause.
    pauseProfile(reason = 'owner-session-change') {
      const id = randomUUID(); profilePauses.set(id, reason); invalidateObservations(); return id;
    },
    resumeProfile(id) {
      if (!profilePauses.delete(id)) return false;
      invalidateObservations(); return true;
    },
    // The owner controller reserves a pause first, then waits here before
    // showing sign-in/maintenance UI. Already-dispatched work must settle.
    whenIdle() { return queue; },
    callTool({ name, arguments: args = {} }, { signal } = {}) {
      if (queued >= maxQueued) return Promise.resolve(reject('busy', 'The operation queue is full; no action was dispatched.'));
      queued++;
      const pending = queue.then(() => dispatch(name, args, signal)).catch(error =>
        error instanceof Gate ? reject(error.status, error.message, error.completion)
          : reject('internal-error', 'The task router failed; no automatic replay was attempted.', 'unknown'));
      queue = pending.catch(() => {});
      return pending.finally(() => { queued--; });
    },
    // Internal host callback only; not an MCP tool. Called when the original
    // command finally acknowledges completion. A fresh snapshot is still needed.
    acknowledgeCompletion(taskToken, pageId, operationId) {
      const task = tasks.get(key(taskToken || ''));
      const page = task?.pages.get(pageId);
      if (!page || page.state !== 'uncertain' || !page.tabId || !operationId || page.pendingOperation !== operationId) return false;
      page.state = 'needs-snapshot'; page.observationId = null; page.pendingOperation = null; return true;
    },
  };
}
