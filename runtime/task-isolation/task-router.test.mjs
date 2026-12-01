import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createTaskRouter } from './task-router.mjs';

function fixture(options = {}) {
  let generation = 'fixture-browser-1', sequence = 0, clock = 100;
  const tabs = new Map([[999, { url: 'https://unrelated.test/', ref: 'dfffe1' }]]), log = [];
  const hooks = {};
  const driver = {
    generation: async () => generation,
    createPage: async url => {
      log.push({ op: 'new' });
      if (hooks.create) return hooks.create(url);
      const id = ++sequence; tabs.set(id, { url, ref: 'd' + id.toString(16).padStart(8, '0') + 'e1' }); return id;
    },
    closePage: async id => { log.push({ op: 'close', id }); tabs.delete(id); },
    run: async (name, id, args, context) => {
      log.push({ op: name, id, args, context });
      if (hooks.run) { const v = await hooks.run(name, id, args); if (v !== undefined) return v; }
      const tab = tabs.get(id); if (!tab) throw new Error('Tab missing');
      if (name === 'browser_snapshot') return { frames: [{ frameId: 0, url: tab.url, title: 'Fixture', lines: [`- button "Save" [ref=${tab.ref}]`] }, ...(hooks.frames || [])] };
      if (name === 'browser_navigate') tab.url = args.url;
      if (name === 'browser_captcha_handoff') return { active: true };
      if (name === 'browser_captcha_handoff_status') return { active: hooks.manualActive ?? false };
      return { ok: true };
    },
  };
  const router = createTaskRouter({ driver, now: () => clock, ...options });
  const call = async (name, args, extra) => router.callTool({ name, arguments: args }, extra);
  const data = r => { assert.notEqual(r.isError, true, JSON.stringify(r.structuredContent)); return r.structuredContent; };
  const begin = async (label = 'Fixture task', requestId = randomUUID()) => data(await call('browser_task_begin', { label, requestId }));
  const page = async task => ({ ...task, ...data(await call('browser_tabs', { taskToken: task.taskToken, action: 'new', requestId: randomUUID(), url: 'https://example.test/' })) });
  const snapshot = async p => ({ ...p, ...data(await call('browser_snapshot', p)) });
  const click = p => call('browser_click', { ...p, target: p.snapshot.frames[0].lines[0].match(/ref=([^\]]+)/)[1] });
  return { router, driver, call, data, begin, page, snapshot, click, tabs, log, hooks,
    changeGeneration: () => { generation += '-new'; }, tick: ms => { clock += ms; } };
}

test('unscoped legacy calls fail before any browser access', async () => {
  const f = fixture(); const r = await f.call('browser_navigate', { url: 'https://example.test/' });
  assert.equal(r.structuredContent.status, 'task-required'); assert.equal(r.structuredContent.actionPerformed, false); assert.equal(f.log.length, 0);
});
test('task creation is idempotent and task tokens are distinct', async () => {
  const f = fixture(), requestId = randomUUID(); const a = await f.begin('A', requestId);
  assert.equal((await f.begin('A', requestId)).taskToken, a.taskToken);
  assert.notEqual((await f.begin('B')).taskToken, a.taskToken);
  assert.equal((await f.call('browser_task_begin', { label: 'different', requestId })).structuredContent.status, 'request-id-conflict');
});
test('each task lists only its own opaque page IDs', async () => {
  const f = fixture(), a = await f.page(await f.begin('A')), b = await f.page(await f.begin('B'));
  const pages = f.data(await f.call('browser_tabs', { ...a, action: 'list' })).pages;
  assert.deepEqual(pages.map(p => p.pageId), [a.pageId]); assert.ok(!JSON.stringify(pages).includes(b.pageId)); assert.ok(!JSON.stringify(pages).includes('999'));
});
test('another task cannot snapshot, click, navigate or close a foreign page', async () => {
  const f = fixture(), a = await f.page(await f.begin('A')), b = await f.page(await f.begin('B')); const count = f.log.length;
  for (const name of ['browser_snapshot', 'browser_click', 'browser_navigate', 'browser_close']) {
    const r = await f.call(name, { ...a, pageId: b.pageId }); assert.equal(r.structuredContent.status, 'page-not-owned');
  }
  assert.equal(f.log.length, count);
});
test('A snapshot, B snapshot, A click targets A without a shared current tab', async () => {
  const f = fixture(), a = await f.snapshot(await f.page(await f.begin('A'))), b = await f.snapshot(await f.page(await f.begin('B')));
  f.data(await f.click(a)); f.data(await f.click(b));
  assert.deepEqual(f.log.filter(x => x.op === 'browser_click').map(x => x.id), [1, 2]);
});
test('B navigation leaves A observation valid', async () => {
  const f = fixture(), a = await f.snapshot(await f.page(await f.begin('A'))), b = await f.snapshot(await f.page(await f.begin('B')));
  f.data(await f.call('browser_navigate', { ...b, url: 'https://another.test/' })); f.data(await f.click(a));
  assert.equal(f.tabs.get(1).url, 'https://example.test/'); assert.equal(f.tabs.get(2).url, 'https://another.test/');
});
test('a newer snapshot of the same page invalidates the old observation', async () => {
  const f = fixture(), a = await f.snapshot(await f.page(await f.begin())); const newer = await f.snapshot(a);
  assert.equal((await f.click(a)).structuredContent.status, 'fresh-snapshot-required'); f.data(await f.click(newer));
});
test('a foreign element reference is rejected before dispatch', async () => {
  const f = fixture(), a = await f.snapshot(await f.page(await f.begin('A'))), b = await f.snapshot(await f.page(await f.begin('B')));
  const target = b.snapshot.frames[0].lines[0].match(/ref=([^\]]+)/)[1]; const count = f.log.length;
  assert.equal((await f.call('browser_click', { ...a, target })).structuredContent.status, 'stale-reference');
  assert.equal((await f.call('browser_snapshot', { ...a, target })).structuredContent.status, 'stale-reference'); assert.equal(f.log.length, count);
});
test('mutations require a fresh snapshot afterward', async () => {
  const f = fixture(), a = await f.snapshot(await f.page(await f.begin())); f.data(await f.click(a));
  assert.equal((await f.click(a)).structuredContent.status, 'fresh-snapshot-required'); f.data(await f.click(await f.snapshot(a)));
});
test('positional tab selection is unavailable', async () => {
  const f = fixture(), a = await f.page(await f.begin()); const count = f.log.length;
  assert.equal((await f.call('browser_tabs', { ...a, action: 'select', index: 0 })).structuredContent.status, 'explicit-page-required'); assert.equal(f.log.length, count);
});
test('a changed browser generation cannot reuse old physical tab IDs', async () => {
  const f = fixture(), a = await f.snapshot(await f.page(await f.begin())); f.changeGeneration(); const count = f.log.length;
  for (const name of ['browser_snapshot', 'browser_click', 'browser_close']) assert.equal((await f.call(name, a)).structuredContent.status, 'page-rebind-required');
  assert.equal(f.log.length, count); assert.ok(f.tabs.has(1));
});
test('a generation change during a write reports unknown completion', async () => {
  const f = fixture(), a = await f.snapshot(await f.page(await f.begin()));
  f.hooks.run = async name => { if (name === 'browser_click') f.changeGeneration(); };
  const r = await f.click(a); assert.equal(r.structuredContent.completion, 'unknown'); assert.equal(f.log.filter(x => x.op === 'browser_click').length, 1);
});
test('an uncertain mutation is never replayed and does not poison another task', async () => {
  const f = fixture(), a = await f.snapshot(await f.page(await f.begin('A'))), b = await f.snapshot(await f.page(await f.begin('B')));
  f.hooks.run = async (name, id) => { if (name === 'browser_click' && id === 1) throw new Error('Timeout after dispatch'); };
  assert.equal((await f.click(a)).structuredContent.status, 'outcome-unknown');
  assert.equal((await f.click(a)).structuredContent.status, 'outcome-unknown');
  assert.equal((await f.call('browser_snapshot', a)).structuredContent.status, 'outcome-unknown');
  assert.equal(f.log.filter(x => x.op === 'browser_click' && x.id === 1).length, 1); f.data(await f.click(b));
  const operationId = f.log.find(x => x.op === 'browser_click' && x.id === 1).context.operationId;
  assert.equal(f.router.acknowledgeCompletion(a.taskToken, a.pageId, randomUUID()), false);
  assert.equal(f.router.acknowledgeCompletion(a.taskToken, a.pageId, operationId), true); f.hooks.run = null;
  f.data(await f.click(await f.snapshot(a))); assert.equal(f.log.filter(x => x.op === 'browser_click' && x.id === 1).length, 2);
});
test('a failed snapshot cannot authorize a write', async () => {
  const f = fixture(), a = await f.snapshot(await f.page(await f.begin()));
  f.hooks.run = async name => { if (name === 'browser_snapshot') throw new Error('Frame detached'); };
  assert.equal((await f.call('browser_snapshot', a)).structuredContent.status, 'snapshot-unavailable');
  assert.equal((await f.click(a)).structuredContent.status, 'fresh-snapshot-required');
});
test('task cleanup closes only its own pages and never the unrelated parked tab', async () => {
  const f = fixture(), a = await f.page(await f.begin('A')); await f.page(a); const b = await f.page(await f.begin('B'));
  assert.equal(f.data(await f.call('browser_task_end', a)).closedPages, 2);
  assert.ok(f.tabs.has(3)); assert.ok(f.tabs.has(999)); f.data(await f.snapshot(b));
  assert.equal(f.data(await f.call('browser_task_end', a)).closedPages, 0);
});
test('expiration preserves pages and status does not resurrect the token', async () => {
  const f = fixture({ idleMs: 10 }), a = await f.page(await f.begin()); f.tick(11);
  assert.equal((await f.call('browser_snapshot', a)).structuredContent.status, 'task-expired');
  f.data(await f.call('browser_task_status', a));
  assert.equal((await f.call('browser_snapshot', a)).structuredContent.status, 'task-expired'); assert.ok(f.tabs.has(1));
  assert.equal(f.data(await f.call('browser_task_end', a)).closedPages, 1);
});
test('manual CAPTCHA pauses all tasks and only its owner can observe completion', async () => {
  const f = fixture(), a = await f.snapshot(await f.page(await f.begin('A'))), b = await f.snapshot(await f.page(await f.begin('B')));
  f.data(await f.call('browser_captcha_handoff', a));
  assert.equal((await f.call('browser_snapshot', b)).structuredContent.status, 'manual-control-active');
  assert.equal((await f.call('browser_captcha_handoff_status', b)).structuredContent.status, 'handoff-not-owned');
  f.data(await f.call('browser_task_status', b)); f.data(await f.call('browser_captcha_handoff_status', a));
  assert.equal((await f.click(a)).structuredContent.status, 'fresh-snapshot-required');
  assert.equal((await f.click(b)).structuredContent.status, 'fresh-snapshot-required'); f.data(await f.click(await f.snapshot(b)));
});
test('uncertain manual handoff keeps the profile gate reserved', async () => {
  const f = fixture(), a = await f.snapshot(await f.page(await f.begin('A'))), b = await f.snapshot(await f.page(await f.begin('B')));
  f.hooks.run = async name => { if (name === 'browser_captcha_handoff') throw new Error('Disconnected after opening'); };
  assert.equal((await f.call('browser_captcha_handoff', a)).structuredContent.completion, 'unknown');
  assert.equal((await f.call('browser_snapshot', b)).structuredContent.status, 'manual-control-active');
  f.hooks.run = null; f.data(await f.call('browser_captcha_handoff_status', a)); f.data(await f.snapshot(a));
});
test('uncertain page creation does not create a replacement or adopt old tabs', async () => {
  const f = fixture(), a = await f.begin(); f.hooks.create = async () => { throw new Error('Lost creation result'); };
  const request = { ...a, action: 'new', requestId: randomUUID() };
  assert.equal((await f.call('browser_tabs', request)).structuredContent.completion, 'unknown');
  assert.equal((await f.call('browser_tabs', request)).structuredContent.completion, 'unknown');
  const status = f.data(await f.call('browser_task_status', a)); assert.equal(status.pages[0].state, 'uncertain');
  assert.equal((await f.call('browser_task_end', a)).structuredContent.status, 'outcome-unknown');
  assert.equal(f.log.filter(x => x.op === 'new').length, 1); assert.ok(f.tabs.has(999));
});
test('a request canceled while queued never dispatches', async () => {
  const f = fixture(), a = await f.snapshot(await f.page(await f.begin('A'))), b = await f.snapshot(await f.page(await f.begin('B')));
  let release; const held = new Promise(r => { release = r; });
  f.hooks.run = async (name, id) => { if (name === 'browser_click' && id === 1) await held; };
  const first = f.click(a); const abort = new AbortController();
  const second = f.call('browser_navigate', { ...b, url: 'https://never.test/' }, { signal: abort.signal });
  abort.abort(); release(); f.data(await first); assert.equal((await second).structuredContent.status, 'canceled');
  assert.equal(f.tabs.get(2).url, 'https://example.test/');
});
test('a full queue returns busy without dispatching or evicting a page', async () => {
  const f = fixture({ maxQueued: 1 }), a = await f.snapshot(await f.page(await f.begin()));
  let release; const held = new Promise(r => { release = r; }); f.hooks.run = async () => { await held; };
  const first = f.click(a); const second = await f.call('browser_task_status', a);
  assert.equal(second.structuredContent.status, 'busy'); assert.equal(second.structuredContent.completion, 'not-dispatched'); release(); f.data(await first);
});
test('missing child-frame lines do not crash a valid main-page snapshot', async () => {
  const f = fixture(); f.hooks.frames = [{ frameId: 5 }, { frameId: 8, lines: [null] }];
  f.data(await f.call('browser_snapshot', await f.page(await f.begin())));
});
test('a missing main frame never authorizes input', async () => {
  const f = fixture(), a = await f.page(await f.begin()); f.hooks.run = async () => ({ frames: [{ frameId: 2, lines: [] }] });
  assert.equal((await f.call('browser_snapshot', a)).structuredContent.status, 'snapshot-unavailable');
  assert.equal((await f.call('browser_click', a)).structuredContent.status, 'fresh-snapshot-required');
});

test('retrying a successful page creation returns the same page', async () => {
  const f = fixture(), a = await f.begin(), request = { ...a, action: 'new', requestId: randomUUID() };
  const first = f.data(await f.call('browser_tabs', request)), next = f.data(await f.call('browser_tabs', request));
  assert.equal(first.pageId, next.pageId); assert.equal(f.log.filter(x => x.op === 'new').length, 1);
  f.data(await f.call('browser_close', { ...a, pageId: first.pageId }));
  assert.equal((await f.call('browser_tabs', request)).structuredContent.status, 'request-retired');
});

test('an old completion receipt cannot unlock a newer uncertain action', async () => {
  const f = fixture(), a = await f.snapshot(await f.page(await f.begin()));
  f.hooks.run = async name => { if (name === 'browser_click') throw new Error('Delayed'); };
  await f.click(a); const firstId = f.log.filter(x => x.op === 'browser_click').at(-1).context.operationId;
  assert.equal(f.router.acknowledgeCompletion(a.taskToken, a.pageId, firstId), true);
  const next = await f.snapshot(a); await f.click(next);
  assert.equal(f.router.acknowledgeCompletion(a.taskToken, a.pageId, firstId), false);
  assert.equal((await f.call('browser_snapshot', a)).structuredContent.status, 'outcome-unknown');
});

test('shared-profile pauses invalidate all tasks and require their exact release IDs', async () => {
  const f = fixture(), a = await f.snapshot(await f.page(await f.begin('A'))), b = await f.snapshot(await f.page(await f.begin('B')));
  const first = f.router.pauseProfile('owner-sign-in'), second = f.router.pauseProfile('profile-maintenance');
  assert.equal((await f.click(a)).structuredContent.status, 'profile-paused');
  assert.equal((await f.call('browser_snapshot', b)).structuredContent.status, 'profile-paused');
  f.data(await f.call('browser_task_status', b));
  assert.equal(f.router.resumeProfile(randomUUID()), false); assert.equal(f.router.resumeProfile(first), true);
  assert.equal((await f.click(a)).structuredContent.status, 'profile-paused'); assert.equal(f.router.resumeProfile(second), true);
  assert.equal((await f.click(a)).structuredContent.status, 'fresh-snapshot-required');
  assert.equal((await f.click(b)).structuredContent.status, 'fresh-snapshot-required'); f.data(await f.click(await f.snapshot(a)));
});

test('an owner pause drains already-dispatched work before manual session changes', async () => {
  const f = fixture(), a = await f.snapshot(await f.page(await f.begin()));
  let release, entered; const held = new Promise(r => { release = r; }), started = new Promise(r => { entered = r; });
  f.hooks.run = async name => { if (name === 'browser_click') { entered(); await held; } };
  const click = f.click(a); await started;
  const pause = f.router.pauseProfile('owner-sign-in'); let drained = false;
  const drain = f.router.whenIdle().then(() => { drained = true; });
  await Promise.resolve(); assert.equal(drained, false); release(); f.data(await click); await drain;
  assert.equal(drained, true); assert.equal((await f.click(a)).structuredContent.status, 'profile-paused');
  f.router.resumeProfile(pause); assert.equal((await f.click(a)).structuredContent.status, 'fresh-snapshot-required');
});
