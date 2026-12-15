// Seeds a throwaway data dir with the cards the screenshot walk-through needs:
//   node e2e/fixtures.mjs <data dir> <agent-wrangler checkout>
// No card has a process (tmux: null), so nothing is ever launched. The status
// each one shows comes from screens.mjs, which rewrites the graph frames the
// browser receives (see STATUS in screens.mjs).
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

export const TASK = { id: 't_e2e', name: 'Checkout redesign' };

// id -> card. Names read like a real board so the screenshots judge real copy.
export const CARDS = {
  'e2e-orch': { name: 'Orchestrator', intent: 'Plan and split the checkout redesign' },
  'e2e-worker': { name: 'Payment form worker', intent: 'Rebuild the payment form', spawnedBy: 'e2e-orch' },
  'e2e-perm': { name: 'Release prep', intent: 'Prepare the 2.4 release' },
  'e2e-ask': { name: 'Schema design', intent: 'Design the orders schema' },
  'e2e-trust': { name: 'New repo setup', intent: 'Bootstrap acme/widgets' },
  'e2e-login': { name: 'Docs refresh', intent: 'Refresh the API docs' },
  'e2e-update': { name: 'Dependency bumps', intent: 'Bump minor versions' },
  'e2e-container': { name: 'Container run', intent: 'Run the suite in a container' },
  'e2e-apierr': { name: 'Big refactor', intent: 'Split the monolith' },
  'e2e-archived': { name: 'Old spike', intent: 'Spike on caching', archived: true },
};

// The archived card's requests. screens.mjs hides them from the browser
// until it answers them; the toast one arrives once toasts are on.
export const ARCHIVED_ASKS = [
  { kind: 'approval', title: 'Delete the caching spike branch?', options: [{ id: 'yes', label: 'Delete it' }, { id: 'no', label: 'Keep it' }] },
  { kind: 'decision', title: 'Keep the spike notes in the wiki?', options: [{ id: 'drop', label: 'Drop them' }, { id: 'keep', label: 'Keep them (Recommended)' }] },
  {
    kind: 'decision',
    title: 'Three decisions to wrap up the caching spike',
    body: 'The spike is done: a read-through cache cut p95 checkout latency from 420 ms to 180 ms.',
    questions: [
      {
        id: 'ship',
        title: 'Ship the cache behind a flag?',
        body: 'It needs a Redis instance in each region. The flag lets us roll it out one region at a time.',
        options: [
          { id: 'no', label: 'Not yet', description: 'Keep it on the branch.' },
          { id: 'flag', label: 'Ship behind a flag (Recommended)', description: 'Off by default; on in eu-west first.' },
          { id: 'on', label: 'Ship it on', description: 'Every region at once.' },
        ],
      },
      {
        id: 'ttl',
        title: 'Which cache lifetime?',
        options: [{ id: 'ttl-60', label: '60 seconds (Recommended)' }, { id: 'ttl-300', label: '5 minutes' }],
      },
      {
        id: 'owner',
        title: 'Who owns the Redis instances?',
        options: [{ id: 'platform', label: 'Platform team (Recommended)' }, { id: 'us', label: 'This team' }],
      },
    ],
  },
];
export const [CARD_TITLE, TOAST_TITLE, MULTI_TITLE] = ARCHIVED_ASKS.map((a) => a.title);

const [dir, repo] = process.argv.slice(2);
if (dir && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const now = Date.now();
  const mappings = {};
  for (const [id, c] of Object.entries(CARDS)) {
    mappings[id] = {
      short: id.slice(4), tmux: null, cwd: null, agent: 'claude', createdAt: now,
      name: c.name, intent: c.intent, archived: Boolean(c.archived),
      ...(c.archived ? { archivedAt: now } : {}),
      ...(c.spawnedBy ? { spawnedBy: c.spawnedBy, parentSession: c.spawnedBy } : {}),
    };
  }
  fs.writeFileSync(path.join(dir, 'mappings.json'), JSON.stringify(mappings));
  const assignments = Object.fromEntries(Object.keys(CARDS).map((id) => [id, TASK.id]));
  fs.writeFileSync(path.join(dir, 'tasks.json'), JSON.stringify({ tasks: [TASK], order: [TASK.id, 'adhoc'], assignments, sessionOrder: {} }));
  // Each card's session-API bearer token, as core issues one to a launched agent.
  const { createTokenStore } = await import(pathToFileURL(path.join(repo, 'server/session-api/tokens.js')).href);
  const tokenStore = createTokenStore({ file: path.join(dir, 'session-tokens.json') });
  const tokens = Object.fromEntries(Object.keys(CARDS).map((id) => [id, tokenStore.issue(id)]));
  fs.writeFileSync(path.join(dir, 'e2e-tokens.json'), JSON.stringify(tokens), { mode: 0o600 });

  // Core refuses /mcp from an archived card, so its requests are made before
  // boot. Answering them is safe: core refuses to deliver to an archived card.
  const { InboxStore } = await import(new URL('../server/store.js', import.meta.url).href);
  const { makeRequestHumanInputTool } = await import(new URL('../server/tools/request-human-input.js', import.meta.url).href);
  const store = new InboxStore({ file: path.join(dir, 'inbox.json') });
  const host = { stores: { inbox: store }, sessions: { get: () => ({ taskId: TASK.id }) }, rebuild: async () => {} };
  const request = makeRequestHumanInputTool();
  for (const args of ARCHIVED_ASKS) {
    const result = await request.handler({ host, caller: 'e2e-archived' }, args);
    if (result.isError) throw new Error(JSON.stringify(result));
  }
}
