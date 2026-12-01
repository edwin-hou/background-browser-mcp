import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createHiddenCompanionTaskTools } from './hidden-companion-driver.mjs';
import { TASK_TOOLS, normalizeTaskRequest } from './mcp-tools.mjs';

// Use the repository's MCP SDK over in-memory transports.
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { ListToolsRequestSchema, CallToolRequestSchema } from '@modelcontextprotocol/sdk/types.js';

async function session(run) {
  let sequence = 0; const log = [];
  const browser = { ready: true, lease: randomUUID(), native: { windowHandle: '1' } };
  const tabs = new Set();
  const taskTools = createHiddenCompanionTaskTools({
    ensureBrowser: async () => browser,
    request: async (connection, op, { tabId }) => {
      assert.equal(connection, browser);
      if (op === 'tabs.new') {
        const id = ++sequence;
        tabs.add(id);
        return { id };
      }
      assert.ok(tabs.has(tabId));
      log.push({ op, id: tabId });
      if (op === 'tabs.close') return { closed: tabs.delete(tabId) };
      if (op === 'snapshot') return { frames: [{ frameId: 0, url: 'https://fixture.test/' + tabId, title: 'Fixture', lines: [`- button "Save" [ref=d${tabId.toString(16).padStart(8, '0')}e1]`] }] };
      return { ok: true };
    },
  });
  const server = new Server({ name: 'task-isolation-fixture', version: '1.0.0' }, { capabilities: { tools: {} } });
  taskTools.register(server, { listSchema: ListToolsRequestSchema, callSchema: CallToolRequestSchema });
  const client = new Client({ name: 'one-shared-upstream-client', version: '1.0.0' });
  const [left, right] = InMemoryTransport.createLinkedPair();
  await server.connect(right); await client.connect(left);
  const call = async (name, args) => client.callTool({ name, arguments: args });
  const good = r => { assert.notEqual(r.isError, true, JSON.stringify(r)); return r.structuredContent; };
  try { await run({ client, call, good, log }); } finally { await client.close(); await server.close(); }
}

test('one real MCP connection safely interleaves two agents', () => session(async ({ call, good, log }) => {
  const a = good(await call('browser_task_begin', { label: 'Agent A', requestId: randomUUID() }));
  const b = good(await call('browser_task_begin', { label: 'Agent B', requestId: randomUUID() }));
  const pa = good(await call('browser_tabs', { taskToken: a.taskToken, action: 'new', requestId: randomUUID() }));
  const pb = good(await call('browser_tabs', { taskToken: b.taskToken, action: 'new', requestId: randomUUID() }));
  const sa = good(await call('browser_snapshot', { taskToken: a.taskToken, pageId: pa.pageId }));
  const sb = good(await call('browser_snapshot', { taskToken: b.taskToken, pageId: pb.pageId }));
  const before = log.length;
  const wrong = await call('browser_navigate', { taskToken: a.taskToken, pageId: pb.pageId, observationId: sa.observationId, url: 'https://wrong.test/' });
  assert.equal(wrong.isError, true); assert.equal(log.length, before);
  const results = await Promise.all([
    call('browser_click', { taskToken: a.taskToken, pageId: pa.pageId, observationId: sa.observationId, target: 'd00000001e1' }),
    call('browser_click', { taskToken: b.taskToken, pageId: pb.pageId, observationId: sb.observationId, target: 'd00000002e1' }),
  ]);
  results.forEach(good); assert.deepEqual(log.filter(x => x.op === 'click').map(x => x.id), [1, 2]);
  good(await call('browser_task_end', { taskToken: a.taskToken }));
  assert.deepEqual(log.filter(x => x.op === 'tabs.close').map(x => x.id), [1]);
  good(await call('browser_snapshot', { taskToken: b.taskToken, pageId: pb.pageId }));
}));

test('cached tool catalogs can carry an explicit scope through the existing dialog tool', () => session(async ({ call, good, log }) => {
  const envelope = (name, args) => call('browser_handle_dialog', { accept: false, promptText: 'task-call:' + JSON.stringify({ name, arguments: args }) });
  const a = good(await envelope('browser_task_begin', { label: 'Cached client', requestId: randomUUID() }));
  const p = good(await envelope('browser_tabs', { taskToken: a.taskToken, action: 'new', requestId: randomUUID() }));
  const s = good(await envelope('browser_snapshot', { taskToken: a.taskToken, pageId: p.pageId }));
  good(await envelope('browser_click', { taskToken: a.taskToken, pageId: p.pageId, observationId: s.observationId, target: 'd00000001e1' }));
  assert.equal(log.filter(x => x.op === 'click').length, 1);
  const before = log.length;
  const bad = await envelope('browser_evaluate', { taskToken: a.taskToken, pageId: p.pageId, observationId: s.observationId, function: '() => 1', filename: 'forbidden' });
  assert.equal(bad.structuredContent.completion, 'not-dispatched'); assert.equal(log.length, before);
}));

test('catalog and request validation require explicit scopes rather than caller metadata', () => session(async ({ client, call, log }) => {
  const tools = (await client.listTools()).tools;
  assert.deepEqual(tools.map(t => t.name), TASK_TOOLS.filter(t => !t.name.startsWith('browser_captcha_handoff')).map(t => t.name));
  for (const name of ['browser_snapshot', 'browser_click', 'browser_navigate', 'browser_close']) {
    const schema = tools.find(t => t.name === name).inputSchema;
    assert.ok(schema.required.includes('taskToken')); assert.ok(schema.required.includes('pageId'));
  }
  assert.ok(tools.find(t => t.name === 'browser_click').inputSchema.required.includes('observationId'));
  const r = await call('browser_click', { target: 'd00000001e1' });
  assert.equal(r.structuredContent.completion, 'not-dispatched'); assert.equal(log.length, 0);
  assert.throws(() => normalizeTaskRequest({ name: 'browser_handle_dialog', arguments: { accept: false, promptText: 'task-call:{"name":"browser_handle_dialog","arguments":{}}' } }));
}));
