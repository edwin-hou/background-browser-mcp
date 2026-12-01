import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createHiddenCompanionDriver, createHiddenCompanionTaskTools } from './hidden-companion-driver.mjs';

const value = response => {
  assert.equal(response.isError, undefined, JSON.stringify(response.structuredContent));
  return response.structuredContent;
};

function fixture() {
  let browser = { ready: true, lease: randomUUID(), native: { windowHandle: '1' } };
  const rpc = [], tabs = new Map([[99, 'https://existing.test/']]);
  let nextId = 10;
  const options = {
    ensureBrowser: async () => browser,
    request: async (connection, op, payload, meta) => {
      assert.equal(connection, browser);
      rpc.push({ op, payload, meta });
      if (op === 'tabs.new') {
        const id = nextId++;
        tabs.set(id, payload.url || 'https://parking.test/');
        return { id };
      }
      assert.ok(tabs.has(payload.tabId));
      if (op === 'tabs.close') return { closed: tabs.delete(payload.tabId) };
      if (op === 'snapshot') return { frames: [{ frameId: 0, url: tabs.get(payload.tabId), lines: [] }] };
      if (op === 'navigate') tabs.set(payload.tabId, payload.url);
      if (op === 'screenshot') return { mimeType: 'image/png', data: 'aW1hZ2U=', source: 'dom-rendered' };
      return { ok: true };
    },
  };
  const { router, register } = createHiddenCompanionTaskTools(options);
  const execute = (name, args) => router.callTool({ name, arguments: args });
  async function begin() {
    const { taskToken } = value(await execute('browser_task_begin', { label: 'Fixture', requestId: randomUUID() }));
    const { pageId } = value(await execute('browser_tabs', { taskToken, action: 'new', requestId: randomUUID() }));
    const { observationId } = value(await execute('browser_snapshot', { taskToken, pageId }));
    return { taskToken, pageId, observationId };
  }
  return { options, router, register, execute, begin, rpc, tabs, changeBrowser(next) { browser = next; } };
}

test('explicit companion RPC interleaves two pages and preserves preexisting tabs', async () => {
  const f = fixture(), a = await f.begin(), b = await f.begin();
  const [an, bn] = await Promise.all([
    f.execute('browser_navigate', { ...a, url: 'https://agent-a.test/' }),
    f.execute('browser_navigate', { ...b, url: 'https://agent-b.test/' }),
  ]);
  value(an);
  value(bn);
  assert.deepEqual(f.rpc.filter(x => x.op === 'navigate').map(x => x.payload.tabId), [10, 11]);
  assert.ok(f.rpc.filter(x => x.op === 'navigate').every(x => x.meta.operationId));
  value(await f.execute('browser_task_end', a));
  assert.deepEqual([...f.tabs], [[99, 'https://existing.test/'], [11, 'https://agent-b.test/']]);
  assert.ok(f.rpc.every(x => !Object.hasOwn(x.payload, 'taskToken')));
});

test('a stale lease cannot dispatch against a new browser', async () => {
  const f = fixture(), driver = createHiddenCompanionDriver(f.options);
  const generation = await driver.generation();
  f.changeBrowser({ ready: true, lease: randomUUID(), native: { windowHandle: '2' } });
  await assert.rejects(driver.closePage(99, { generation }), /lease changed/);
  assert.equal(f.rpc.length, 0);
});

test('a window without a verified handle is rejected', async () => {
  const f = fixture(), driver = createHiddenCompanionDriver(f.options);
  f.changeBrowser({ ready: true, lease: randomUUID(), native: { windowHandle: '0' } });
  await assert.rejects(driver.generation(), /verified owned window/);
  assert.equal(f.rpc.length, 0);
});

test('invalid URLs leave the current observation usable', async () => {
  const f = fixture(), a = await f.begin(), count = f.rpc.length;
  const bad = await f.execute('browser_navigate', { ...a, url: 'file:///fixture.txt' });
  assert.equal(bad.structuredContent.status, 'invalid-url');
  assert.equal(bad.structuredContent.completion, 'not-dispatched');
  assert.equal(f.rpc.length, count);
  value(await f.execute('browser_navigate', { ...a, url: 'https://fixture.test/' }));
});

test('screenshots remain image content with separate provenance', async () => {
  const f = fixture(), a = await f.begin();
  const reply = await f.execute('browser_take_screenshot', a);
  assert.equal(reply.content[0].type, 'image');
  assert.equal(value(reply).result.source, 'dom-rendered');
  assert.equal(value(reply).result.data, undefined);
});

test('manual handoff is omitted until the native host can isolate it', async () => {
  const f = fixture(), handlers = new Map();
  f.register({ setRequestHandler: (schema, handler) => handlers.set(schema, handler) }, { listSchema: 'list', callSchema: 'call' });
  const listed = await handlers.get('list')();
  assert.ok(!listed.tools.some(tool => tool.name.startsWith('browser_captcha_handoff')));
  const a = await f.begin(), count = f.rpc.length;
  const denied = await f.execute('browser_captcha_handoff', a);
  assert.equal(denied.structuredContent.status, 'handoff-unavailable');
  assert.equal(f.rpc.length, count);
});
