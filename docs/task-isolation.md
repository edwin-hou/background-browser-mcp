# Isolating Background Browser tasks

The Hidden Companion backend currently uses one selected tab for the entire
browser connection. Its queue orders individual calls. Another chat can still
select a different tab between the first chat's snapshot and next action. The
OAuth gateway uses one upstream client, so that client's transport session
cannot identify a chat.

The modules in `runtime/task-isolation/` implement a task contract for the
custom Hidden Companion. They are available as source for integration. This
repository's default server and existing installations still use their original
tool catalogs and browser behavior.

## How the calls fit together

1. Start a browser task with `browser_task_begin(label, requestId)`. Keep the
   returned task token in the calling chat or agent.
2. Create a page with `browser_tabs(taskToken, action="new", requestId, url)`.
   Keep the returned page ID. Use a fresh random UUID for each new request.
3. Read the page with `browser_snapshot(taskToken, pageId)`. Use the returned
   observation ID and element reference for the next action on that page.
4. Take a new snapshot after each mutation. Other tasks can act between those
   calls without changing your page.
5. End the task with `browser_task_end(taskToken)` to close its confirmed pages.

A retry of task or page creation with the same request ID returns the original
result. Keep task tokens and start request IDs private to the calling workflow.
If a page creation or mutation has uncertain completion, check the task status
and recover the original result. An unresolved operation blocks further writes
to that page. A late completion receipt applies only to the original command
and a fresh snapshot is still required.

Page IDs and snapshot references are scoped inside the same authorized Chrome
Default profile. Website cookies and login state remain shared. Sign-in and
maintenance pause dispatch across tasks and drain requests that already started.
All affected observations expire when the profile resumes. The current native
CAPTCHA handoff reveals the shared work window, so the adapter leaves that
operation unavailable until the host can show one task's page in isolation.

The cached catalog path uses `browser_handle_dialog` with `accept: false` and
`promptText` containing `task-call:` followed by a JSON object with `name` and
`arguments`. It uses the same argument validation and tool allowlist.

## Integration and rollout

`createHiddenCompanionTaskTools({ ensureBrowser, request })` binds the router
to the Hidden Companion's explicit tab RPC. The host supplies its existing
window verification and request functions. The adapter checks the companion
lease again at dispatch to avoid reusing tab IDs after reconnection. It never
uses the old selected tab.

Before activating the feature in an installation:

- Register a single router at the custom backend for both remote and local
  traffic. Route every page operation through it and retire unscoped legacy
  routes at the same time. Forward scoped close calls directly to the router.
  A wrapper that lists tabs and closes by index would bypass the contract.
- Wire late responses to the original operation IDs, and drain the queue before
  owner sign-in or maintenance. The included callback applies to delayed page
  mutations. Recovery of an uncertain page creation or close needs an exact
  host receipt and remains a host responsibility.
- Bind task ownership to verified window and tab identities across reconnects
  before offering recovery. The prototype keeps ownership in memory and fails
  closed if its lease changes. Its bounded registry does not yet adopt or
  recover tabs after a restart.
- Preserve existing tabs and unsaved forms during migration. The current
  companion closes its owned tabs when the backend disconnects. Use a
  preservation-safe host update or wait until the old work is finished before
  restarting it. Keep legacy tabs outside the new ownership registry.
- Expose capabilities such as approved attachment and manual CAPTCHA only
  once they can enforce the same ownership boundary. Test two separate clients
  with disposable pages through the installed connector, then verify cleanup
  leaves the unrelated page and hidden window in place.

The automated suite includes router cases, real MCP SDK round trips over an
in-memory transport, and fixtures for the Hidden Companion request adapter.
It does not open any browser or user account. Run `npm ci --prefix runtime`
and `npm test` from the repository root.
