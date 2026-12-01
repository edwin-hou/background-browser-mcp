const string = { type: 'string' };
const context = {
  taskToken: { type: 'string', pattern: '^[a-f0-9]{64}$', description: 'Token returned by this task\'s browser_task_begin. Never borrow another task\'s token.' },
  pageId: { type: 'string', description: 'Opaque page ID returned for this task. Never use a Chrome tab index.' },
  observationId: { type: 'string', description: 'Receipt from this exact page\'s latest successful snapshot. Required before acting.' },
};
function tool(name, description, props = {}, required = [], scope = 'action') {
  const scopeFields = scope === 'none' ? {} : scope === 'task' ? { taskToken: context.taskToken }
    : scope === 'page' ? { taskToken: context.taskToken, pageId: context.pageId } : context;
  return { name, description, inputSchema: { type: 'object', properties: { ...scopeFields, ...props },
    required: [...Object.keys(scopeFields), ...required], additionalProperties: false } };
}
export const TASK_TOOLS = [
  tool('browser_task_begin', 'Begin one isolated browser task per chat or agent. Reuse requestId only to recover the same task creation reply.', { label: { ...string, maxLength: 120 }, requestId: string }, ['label', 'requestId'], 'none'),
  tool('browser_task_status', 'Read only this task\'s page states. Does not reveal other tasks.', {}, [], 'task'),
  tool('browser_task_end', 'Close only this task\'s known pages. Never stop the browser or close other tasks.', {}, [], 'task'),
  tool('browser_tabs', 'List/create/close this task\'s pages. New requires requestId; close requires pageId. There is no global selected tab.', {
    action: { type: 'string', enum: ['list', 'new', 'close'] }, requestId: string, pageId: context.pageId, url: string,
  }, ['action'], 'task'),
  tool('browser_snapshot', 'Observe this exact task page; use the returned observationId for its next action.', { target: string, depth: { type: 'number' }, boxes: { type: 'boolean' } }, [], 'page'),
  tool('browser_navigate', 'Navigate this exact page, then take a fresh snapshot.', { url: string }, ['url']),
  tool('browser_navigate_back', 'Go back in this exact page, then take a fresh snapshot.'),
  tool('browser_click', 'Click a reference from this page\'s current snapshot.', { target: string, element: string }, ['target']),
  tool('browser_type', 'Fill an editable reference from this page\'s current snapshot.', { target: string, text: string, submit: { type: 'boolean' }, slowly: { type: 'boolean' } }, ['target', 'text']),
  tool('browser_fill_form', 'Fill references from this page\'s current snapshot.', { fields: { type: 'array', items: {
    type: 'object', properties: { name: string, element: string, target: string, type: string, value: string },
    required: ['name', 'target', 'type', 'value'],
  } } }, ['fields']),
  tool('browser_select_option', 'Select options in this page only.', { target: string, values: { type: 'array', items: string } }, ['target', 'values']),
  tool('browser_press_key', 'Dispatch a DOM key event on this explicit page only.', { key: string }, ['key']),
  tool('browser_evaluate', 'Evaluate within this explicit page; completion invalidates its previous observation.', { function: { ...string, maxLength: 48000 }, target: string, element: string }, ['function']),
  tool('browser_take_screenshot', 'Read a labeled DOM rendering or image/canvas from this exact page.', { target: string, fullPage: { type: 'boolean' }, type: { type: 'string', enum: ['png', 'jpeg', 'webp'] } }),
  tool('browser_close', 'Close only this exact task-owned page; keep other tasks and the hidden window.', {}, [], 'page'),
  tool('browser_captcha_handoff', 'Reserve profile-wide manual control for this task page. All other automated page work pauses.', { reason: { type: 'string', enum: ['manual', 'unsupported', 'stuck', 'animated'] } }),
  tool('browser_captcha_handoff_status', 'Observe only this task\'s active handoff. Once complete, take a fresh snapshot.', { waitSeconds: { type: 'number' } }, [], 'page'),
  tool('browser_handle_dialog', 'Cached-catalog compatibility: accept:false, promptText:"task-call:" followed by JSON {name,arguments} for one listed task-scoped tool. Never infer a task from a shared connection.', { accept: { type: 'boolean' }, promptText: { ...string, maxLength: 48000 } }, ['accept', 'promptText'], 'none'),
];
const catalog = new Map(TASK_TOOLS.map(t => [t.name, t]));
function validate(value, schema, path) {
  if (schema.type === 'object') {
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(path + ' must be an object.');
    for (const name of schema.required || []) if (!Object.hasOwn(value, name)) throw new Error(path + '.' + name + ' is required.');
    for (const [name, item] of Object.entries(value)) {
      if (!schema.properties[name]) throw new Error(path + '.' + name + ' is unsupported.');
      validate(item, schema.properties[name], path + '.' + name);
    }
  } else if (schema.type === 'array') {
    if (!Array.isArray(value)) throw new Error(path + ' must be an array.');
    for (const item of value) validate(item, schema.items, path);
  } else if (typeof value !== schema.type || (schema.type === 'number' && !Number.isFinite(value))) throw new Error(path + ' has the wrong type.');
  if (schema.maxLength && value.length > schema.maxLength) throw new Error(path + ' is too long.');
  if (schema.pattern && !new RegExp(schema.pattern).test(value)) throw new Error(path + ' is invalid.');
  if (schema.enum && !schema.enum.includes(value)) throw new Error(path + ' is unsupported.');
}
export function normalizeTaskRequest(params) {
  let request = { name: params.name, arguments: params.arguments || {} };
  if (request.name === 'browser_handle_dialog') {
    validate(request.arguments, catalog.get(request.name).inputSchema, 'arguments');
    if (request.arguments.accept !== false || !request.arguments.promptText.startsWith('task-call:')) throw new Error('Use an explicit task-call envelope; unscoped dialog commands are disabled.');
    request = JSON.parse(request.arguments.promptText.slice('task-call:'.length));
    if (!request || Object.keys(request).some(k => !['name', 'arguments'].includes(k)) || request.name === 'browser_handle_dialog') throw new Error('Invalid task-call envelope.');
  }
  const description = catalog.get(request.name);
  if (!description) throw new Error('This tool has no task-scoped adapter.');
  validate(request.arguments || {}, description.inputSchema, 'arguments');
  if (request.name === 'browser_tabs' && request.arguments.action === 'new' && !request.arguments.requestId) throw new Error('Page creation requires requestId.');
  if (request.name === 'browser_tabs' && request.arguments.action === 'close' && !request.arguments.pageId) throw new Error('Page close requires pageId.');
  return request;
}
export function registerTaskTools(server, { listSchema, callSchema, router, manualHandoff = true }) {
  const tools = manualHandoff ? TASK_TOOLS : TASK_TOOLS.filter(t => !t.name.startsWith('browser_captcha_handoff'));
  const enabled = new Set(tools.map(t => t.name));
  server.setRequestHandler(listSchema, async () => ({ tools }));
  server.setRequestHandler(callSchema, async (request, extra) => {
    let normalized;
    try {
      normalized = normalizeTaskRequest(request.params);
      if (!enabled.has(normalized.name)) throw new Error('This host cannot safely perform that task-scoped operation.');
    }
    catch (error) {
      const data = { status: 'invalid-task-request', completion: 'not-dispatched', actionPerformed: false, retryable: false, message: error.message };
      return { isError: true, structuredContent: data, content: [{ type: 'text', text: JSON.stringify(data) }] };
    }
    return router.callTool(normalized, { signal: extra?.signal });
  });
}
