import { createTaskRouter } from './task-router.mjs';
import { registerTaskTools } from './mcp-tools.mjs';

const RPC_OPERATIONS = new Map([
  ['browser_snapshot', 'snapshot'],
  ['browser_navigate', 'navigate'],
  ['browser_navigate_back', 'back'],
  ['browser_click', 'click'],
  ['browser_type', 'type'],
  ['browser_fill_form', 'fill'],
  ['browser_select_option', 'select'],
  ['browser_press_key', 'key'],
  ['browser_evaluate', 'evaluate'],
  ['browser_take_screenshot', 'screenshot'],
]);

// Bind the router to the companion's existing explicit-tab RPC. The host must
// pass its own in-process callbacks, never a caller-provided connection or ID.
export function createHiddenCompanionDriver({ ensureBrowser, request }) {
  if (typeof ensureBrowser !== 'function' || typeof request !== 'function') {
    throw new TypeError('The hidden browser connection and RPC are required.');
  }
  async function connection(generation) {
    const browser = await ensureBrowser();
    if (!browser.ready || typeof browser.lease !== 'string' || !browser.lease ||
        typeof browser.native?.windowHandle !== 'string' || !/^[1-9]\d*$/.test(browser.native.windowHandle)) {
      throw new Error('The hidden companion has no verified owned window.');
    }
    if (generation !== undefined && browser.lease !== generation) {
      throw new Error('The companion lease changed before dispatch.');
    }
    return browser;
  }
  function sanitizedUrl(value) {
    if (value === undefined) return undefined;
    const url = new URL(value);
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) {
      throw new Error('Use an HTTP(S) page URL without embedded credentials.');
    }
    return url.href;
  }

  return {
    validateUrl: sanitizedUrl,
    // The currently installed native handoff shows the whole owned window.
    // Do not expose it for concurrent tasks until the host isolates that UI.
    manualHandoff: false,
    async generation() {
      return (await connection()).lease;
    },
    async createPage(url, { generation } = {}) {
      const browser = await connection(generation);
      const created = await request(browser, 'tabs.new', { url: sanitizedUrl(url) });
      return created?.id;
    },
    async closePage(tabId, { generation } = {}) {
      const browser = await connection(generation);
      const close = await request(browser, 'tabs.close', { tabId });
      if (close?.closed !== true) throw new Error('The explicit tab close was not confirmed.');
    },
    async run(name, tabId, args, { operationId, generation } = {}) {
      const operation = RPC_OPERATIONS.get(name);
      if (!operation) throw new Error('No hidden companion adapter for this operation.');
      const browser = await connection(generation);
      const payload = { ...args, tabId };
      if (operation === 'navigate') payload.url = sanitizedUrl(payload.url);
      return request(browser, operation, payload, { operationId });
    },
  };
}

export function createHiddenCompanionTaskTools(options) {
  const driver = createHiddenCompanionDriver(options);
  const router = createTaskRouter({ driver });
  return {
    router,
    register(server, schemas) {
      registerTaskTools(server, { ...schemas, router, manualHandoff: driver.manualHandoff });
    },
  };
}
