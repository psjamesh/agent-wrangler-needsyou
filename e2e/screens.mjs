// Screenshot walk-through of every "Needs you" interruption type, against the
// throwaway wrangler e2e/run.sh boots:
//   node e2e/screens.mjs <port> <out dir>
//
// How each interruption is made:
//   - Agent requests (decision, approval, question, action) go through the real
//     /mcp as the card that asks, the same call an agent makes.
//   - Status needs (permission prompt, AskUserQuestion, trust, sign-in, update,
//     container, API error) need a session really waiting, which a card with no
//     process can't be. So the browser's WebSocket is routed and every graph
//     frame it receives has those cards' status rewritten (STATUS below). The
//     board, the real observer, reconcile and the view then run unchanged, so
//     the screenshots show the true end-to-end result.
//
// Safety: nothing here clicks a card or "Open session" (either can resume a
// dormant card and launch a billed agent), and the only answer sent goes to an
// archived card, which core refuses to deliver to.
//
// Exits 1 if a step's expectation fails; the screenshots so far are kept.
import fs from 'node:fs';
import path from 'node:path';
import { chromium } from 'playwright-core';
import { CARD_TITLE, TOAST_TITLE, MULTI_TITLE } from './fixtures.mjs';

const [portArg, outArg] = process.argv.slice(2);
const port = Number(portArg);
if (!port || !outArg) { console.error('usage: node e2e/screens.mjs <port> <out dir>'); process.exit(2); }
const out = path.resolve(outArg);
fs.rmSync(out, { recursive: true, force: true });
fs.mkdirSync(out, { recursive: true });
const base = `http://127.0.0.1:${port}`;
const VIEW = '#view=ext:needsyou:inbox';

// The status each card shows while its interruption is on. Strings are the
// ones core emits (server/tmux-scraper.js, server/state-reader.js).
const NEEDS = {
  'e2e-perm': { waitingFor: 'Bash: npm publish --access public', waitingReason: null },
  'e2e-ask': { waitingFor: 'input needed', waitingReason: null },
  'e2e-trust': { waitingFor: 'trust dialog', waitingReason: null },
  'e2e-login': { waitingFor: 'Select login method', waitingReason: null },
  'e2e-update': { waitingFor: 'CLI update available, restart to apply', waitingReason: null },
  'e2e-container': { waitingFor: 'container bring-up failed: port 5432 is already in use', waitingReason: null },
  'e2e-apierr': { waitingFor: 'API Error: 401 invalid x-api-key', waitingReason: 'api-error-blocking' },
};
const STATUS = new Map(); // sessionId -> { status, waitingFor, waitingReason }
const HIDDEN = new Set([CARD_TITLE, TOAST_TITLE, MULTI_TITLE]); // request titles kept out of the browser's graph

const failures = [];
const notes = [];
const expect = (ok, what) => {
  if (ok) console.log(`ok: ${what}`);
  else { failures.push(what); console.error(`FAIL: ${what}`); }
  return ok;
};

// ── /mcp as a given card, as an agent calls it ───────────────────────────────
const tokens = JSON.parse(fs.readFileSync(path.join(process.env.E2E_DATA_DIR, 'e2e-tokens.json'), 'utf8'));
let rpc = 0;
async function ask(caller, args) {
  const res = await fetch(`${base}/mcp`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', Authorization: `Bearer ${tokens[caller]}` },
    body: JSON.stringify({ jsonrpc: '2.0', id: ++rpc, method: 'tools/call', params: { name: 'request_human_input', arguments: args } }),
  });
  const r = await res.json();
  return { id: r.result?.structuredContent?.id, error: r.result?.isError ? r.result.content?.[0]?.text : r.error?.message };
}

// ── browser ──────────────────────────────────────────────────────────────────
const browser = await chromium.launch(process.env.E2E_CHROME_CHANNEL ? { channel: process.env.E2E_CHROME_CHANNEL } : {});
let shotNo = 0;
const consoleErrors = [];

async function openBoard({ theme = 'dark', width = 1400, height = 900, scale = 2 } = {}) {
  const context = await browser.newContext({ viewport: { width, height }, deviceScaleFactor: scale });
  await context.addInitScript((t) => { try { localStorage.setItem('cm-style', t); } catch {} }, theme);
  let toPage = null;
  let lastRaw = null;
  const rewrite = (raw) => {
    let m;
    try { m = JSON.parse(raw); } catch { return raw; }
    const graph = m.type === 'graph' ? m.graph : m.type === 'state' ? m : null;
    if (!graph) return raw;
    lastRaw = raw;
    for (const inbox of [graph.inbox, ...Object.values(graph.ext || {}).map((e) => e?.inbox)]) {
      if (Array.isArray(inbox?.items)) inbox.items = inbox.items.filter((i) => !HIDDEN.has(i.title));
    }
    for (const list of [graph.sessions, graph.nodes]) {
      for (const s of Array.isArray(list) ? list : []) {
        const over = STATUS.get(s.sessionId);
        if (over) Object.assign(s, over, { dormant: false });
      }
    }
    const compat = graph.compat?.sessionFields;
    if (compat && typeof compat === 'object') {
      for (const [sid, over] of STATUS) if (compat[sid]) Object.assign(compat[sid], over, { dormant: false });
    }
    return JSON.stringify(m);
  };
  await context.routeWebSocket(/\/ws(\?|$)/, (ws) => {
    const server = ws.connectToServer();
    toPage = ws;
    server.onMessage((msg) => ws.send(typeof msg === 'string' ? rewrite(msg) : msg));
    ws.onMessage((msg) => server.send(msg));
  });
  const page = await context.newPage();
  page.on('console', (m) => { if (m.type() === 'error') consoleErrors.push(m.text()); });
  page.on('pageerror', (e) => consoleErrors.push(String(e)));
  await page.goto(`${base}/`);
  await page.waitForSelector('#nav-rail');
  await page.waitForTimeout(1500);
  // Push the newest graph again with the current STATUS, without waiting for
  // the server's next rebuild.
  const refresh = async () => {
    if (toPage && lastRaw) toPage.send(rewrite(lastRaw));
    await page.waitForTimeout(600);
  };
  return { context, page, refresh };
}

async function shot(page, name, { el, note } = {}) {
  const file = `${String(++shotNo).padStart(2, '0')}-${name}.png`;
  if (el) await page.locator(el).first().screenshot({ path: path.join(out, file) });
  else await page.screenshot({ path: path.join(out, file) });
  notes.push(`${file}${note ? `: ${note}` : ''}`);
  console.log(`shot: ${file}`);
}

const view = (page) => page.evaluate((h) => { location.hash = h; }, VIEW).then(() => page.waitForSelector('.ibx-root'));
const board = (page) => page.evaluate(() => { location.hash = ''; document.querySelector('#nav-rail button[data-view="grid"]')?.click(); }).then(() => page.waitForTimeout(500));
const openRows = (page) => page.locator('.ibx-queue .ibx-row:not(.ibx-closed-row):not(.ibx-leaving)');
const closedRows = (page) => page.locator('.ibx-queue .ibx-row.ibx-closed-row:not(.ibx-leaving)');
const showFilter = async (page, name) => {
  await page.locator(`.ibx-filter[data-filter="${name}"]`).click();
  await page.waitForTimeout(300);
};
const pressedFilter = (page) => page.locator('.ibx-filter[aria-pressed="true"]').getAttribute('data-filter');
const rowTitled = (page, text) => page.locator('.ibx-row', { hasText: text }).first();
const inboxState = (page) => page.evaluate(() => ({
  rows: [...document.querySelectorAll('.ibx-queue .ibx-row .ibx-row-title')].map((e) => e.textContent),
  closed: [...document.querySelectorAll('.ibx-queue .ibx-row.ibx-closed-row .ibx-row-title')].map((e) => e.textContent),
}));

try {
  // ── 1. Empty: nothing needs the human ──────────────────────────────────────
  let { context, page, refresh } = await openBoard();
  await shot(page, 'board-empty', { note: 'board, nothing needed: no pills, no rail badge' });
  await view(page);
  await shot(page, 'queue-empty', { note: 'the empty queue' });
  expect(await page.locator('.ibx-next').count() === 0, 'there is no Next button (0.1.3): the n key does its job');
  expect(await pressedFilter(page) === 'open', 'the view opens on the Open filter');
  expect(await page.locator('.ibx-count').isHidden(), 'no "N open" count when nothing is open');
  expect(await page.locator('.ibx-recent').count() === 0, 'the Recently resolved strip is gone (0.1.4)');

  // ── 2. Every status interruption ───────────────────────────────────────────
  for (const [sid, need] of Object.entries(NEEDS)) STATUS.set(sid, { status: 'needs-you', ...need });
  await refresh();
  await page.waitForFunction((n) => document.querySelectorAll('.ibx-queue .ibx-row').length >= n, Object.keys(NEEDS).length, { timeout: 15_000 })
    .catch(() => {});
  expect(await openRows(page).count() === Object.keys(NEEDS).length, `one status item per needs-you card (${Object.keys(NEEDS).length})`);

  // ── 3. Every agent request kind ────────────────────────────────────────────
  const decision = await ask('e2e-orch', {
    kind: 'decision',
    title: 'Card form: build on Stripe Elements or our own inputs?',
    body: [
      'The payment form worker is ready to start. The choice changes most of its work.',
      '',
      '- **Stripe Elements:** PCI scope stays with Stripe; styling is limited to their theme API.',
      '- **Own inputs:** full control of the design, but we take on SAQ A-EP scope.',
      '',
      '**Recommendation:** Stripe Elements. The design team signed off on its theme.',
    ].join('\n'),
    options: [
      { id: 'own', label: 'Our own inputs', description: 'Full design control, more PCI work.' },
      { id: 'elements', label: 'Stripe Elements (Recommended)', description: 'Less PCI scope.' },
    ],
    allow_free_text: true,
    dedupe_key: 'card-form',
  });
  const approval = await ask('e2e-orch', {
    kind: 'approval',
    title: 'Force-push the rebased redesign branch?',
    body: 'I rebased `redesign/checkout` onto `main` to drop the reverted spike. Pushing needs `--force-with-lease`; two other worktrees track this branch.',
    options: [{ id: 'yes', label: 'Force-push' }, { id: 'no', label: "Don't push" }],
    urgency: 'high',
  });
  const action = await ask('e2e-orch', {
    kind: 'action',
    title: 'Approve the GitHub app install on acme/widgets',
    body: 'The deploy preview needs the GitHub app on `acme/widgets`. Open https://github.com/apps/example/installations/new, approve it, then reply **done**.',
    blocking: false,
  });
  for (const [name, r] of Object.entries({ decision, approval, action })) expect(r.id, `${name} request accepted${r.error ? ` (${r.error})` : ''}`);

  // A spawned worker is refused (no item), then allowed from its card menu.
  const refused = await ask('e2e-worker', { kind: 'question', title: 'Which currency formats must the form support?' });
  expect(!refused.id && /launched by another session/.test(refused.error ?? ''), 'the spawned worker is refused');
  notes.push(`(worker refusal text: ${refused.error})`);

  await board(page);
  await refresh();
  await shot(page, 'board-needs', { note: 'board with every interruption: card status, pills, rail badge' });
  await shot(page, 'rail', { el: '#nav-rail', note: 'rail: the person icon and its open-count badge' });
  const permCard = page.locator('[data-sid="e2e-perm"]').first();
  if (await permCard.count()) await shot(page, 'card-status', { el: '[data-sid="e2e-perm"]', note: 'a card in needs-you, with the pill' });
  const orchCard = page.locator('[data-sid="e2e-orch"]').first();
  if (await orchCard.count()) await shot(page, 'card-agent', { el: '[data-sid="e2e-orch"]', note: 'a card with three agent requests (pill count)' });

  // The worker's card menu: allow it to ask.
  const workerCard = page.locator('[data-sid="e2e-worker"]').first();
  if (expect(await workerCard.count() > 0, "the worker's card is on the board")) {
    await workerCard.click({ button: 'right' });
    await page.waitForTimeout(400);
    await shot(page, 'card-menu-worker', { note: "the worker's card menu: one can-ask item, 'Let it ask you directly', unticked" });
    const allow = page.getByText('Let it ask you directly').first();
    if (expect(await allow.count() > 0, 'the card menu offers "Let it ask you directly"')) {
      await allow.click();
      await page.waitForTimeout(800);
      await workerCard.click({ button: 'right' });
      await page.waitForTimeout(400);
      const ticked = page.locator('.context-menu-item', { hasText: 'Let it ask you directly' }).first();
      expect(((await ticked.textContent()) ?? '').includes('✓'), 'after allowing, the item shows a tick');
      await shot(page, 'card-menu-worker-allowed', { note: "after allowing: the same item, 'Let it ask you directly ✓', ticked" });
      await page.keyboard.press('Escape');
    }
  }
  const question = await ask('e2e-worker', {
    kind: 'question',
    title: 'Which currency formats must the form support?',
    body: 'The brief says "international". Tell me which locales, or I will ship `en-GB`, `en-US` and `de-DE`.',
  });
  expect(question.id, `the allowed worker's question is accepted${question.error ? ` (${question.error})` : ''}`);

  // ── 4. The queue, then each item in turn ───────────────────────────────────
  await view(page);
  await refresh();
  await page.waitForTimeout(500);
  const st = await inboxState(page);
  console.log('queue order:', JSON.stringify(st.rows));
  notes.push(`(queue order: ${st.rows.join(' | ')})`);
  await shot(page, 'queue-full', { note: 'the full queue, first item selected' });
  const q = await page.evaluate(() => [...document.querySelectorAll('.ibx-queue .ibx-row')].map((r) => ({
    label: r.querySelector('.ibx-row-kind-label')?.textContent,
    title: r.querySelector('.ibx-row-title')?.textContent,
    alarm: r.classList.contains('ibx-alarm'),
    status: r.classList.contains('ibx-kind-blocked'),
    urgent: r.querySelector('.ibx-tag-urgent')?.textContent,
  })));
  notes.push(`(queue labels: ${q.map((r) => `${r.label}${r.alarm ? '*' : ''}`).join(' | ')})`);
  const statusLabels = new Set(q.filter((r) => r.status).map((r) => r.label));
  expect(q.filter((r) => r.alarm).length === 2, `only the API error and the container failure are red (${q.filter((r) => r.alarm).map((r) => r.title).join(', ')})`);
  expect(statusLabels.size >= 6, `status items carry their own labels (${[...statusLabels].join(', ')})`);
  // Tier 0 is the status items and urgent requests, oldest first (F4). Here
  // the status needs were raised first, so the approval follows them.
  const forceAt = q.findIndex((r) => /Force-push/.test(r.title));
  const firstNormal = q.findIndex((r) => !r.status && !r.urgent);
  expect(forceAt >= 0 && forceAt < firstNormal && q[forceAt].urgent === 'Urgent',
    `the urgent approval sorts with the blockers, before every other request, tagged (at ${forceAt})`);
  expect(await page.locator('.ibx-detail .ibx-d-title').count() === 1, 'the queue opens on its first item');
  const countText = (await page.locator('.ibx-count').textContent())?.trim();
  expect(countText === `${q.length} open`, `the head says "${q.length} open" (got "${countText}")`);
  const openBtn = (await page.locator('.ibx-filter[data-filter="open"]').textContent())?.trim();
  expect(openBtn === `Open (${q.length})`, `the Open filter counts the queue (got "${openBtn}")`);

  const count = await openRows(page).count();
  for (let i = 0; i < count; i++) {
    const row = openRows(page).nth(i);
    const title = (await row.locator('.ibx-row-title').textContent())?.trim();
    await row.click();
    await page.waitForTimeout(300);
    const slug = title.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40);
    await shot(page, `item-${slug}`, { note: `detail: "${title}"` });
  }

  // The decision: the recommended option first and marked, and a note typed.
  // No option is clicked: one click answers, and its card is live.
  await rowTitled(page, 'Card form').click();
  await page.waitForTimeout(200);
  const optionIds = await page.locator('.ibx-detail-pane .ibx-option').evaluateAll((els) => els.map((e) => e.dataset.optionId));
  expect(optionIds.join(',') === 'elements,own', `the recommended option is listed first (${optionIds.join(',')})`);
  const badge = (await page.locator('.ibx-detail-pane .ibx-option').first().locator('.ibx-tag-recommended').textContent())?.trim();
  expect(badge === 'Recommended', 'the recommended option is tagged');
  const firstLabel = (await page.locator('.ibx-detail-pane .ibx-option-label').first().textContent())?.trim();
  expect(firstLabel === 'Stripe Elements', `its label is shown without the suffix (${firstLabel})`);
  const note = page.locator('.ibx-detail-pane .ibx-text');
  if (await note.count()) await note.fill('Fine, but keep the input masks we already have.');
  await page.waitForTimeout(200);
  await shot(page, 'decision-one-click', { note: 'decision: the recommended option first and tagged, a note typed to go with a click' });
  await page.locator('.ibx-detail-pane .ibx-detail').screenshot({ path: path.join(out, 'card-one-click.png') }).catch(() => {});

  // Dismiss asks for confirmation.
  await rowTitled(page, 'GitHub app').click();
  await page.locator('.ibx-detail-pane .ibx-dismiss').first().click();
  await page.waitForTimeout(200);
  await shot(page, 'dismiss-confirm', { note: 'dismiss confirmation' });
  await page.locator('.ibx-confirm-no').first().click();

  // Keyboard: n jumps to the top item (from the top, to the second).
  await page.locator('.ibx-queue .ibx-row').first().click();
  await page.keyboard.press('n');
  await page.waitForTimeout(200);
  await shot(page, 'keyboard-next', { note: 'after pressing n on the top item: the second item selected, focus ring visible' });

  // ── 5. Answering: the archived card, which core refuses to deliver to ─────
  HIDDEN.delete(CARD_TITLE);
  await refresh();
  const configPath = path.join(process.env.E2E_DATA_DIR, 'config.json');
  const config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
  config.extensionSettings = { ...config.extensionSettings, needsyou: { ...config.extensionSettings?.needsyou, toastNotifications: true } };
  fs.writeFileSync(configPath, JSON.stringify(config, null, 2));
  if (expect(await rowTitled(page, 'caching spike').count() === 1, 'the archived card has a request (seeded before boot)')) {
    await rowTitled(page, 'caching spike').click();
    await page.locator('.ibx-detail-pane .ibx-option').first().click();
    await page.waitForTimeout(1500);
    const failed = await page.locator('.ibx-row', { hasText: 'caching spike' }).first().locator('.ibx-tag-failed').textContent().catch(() => '');
    expect(failed?.trim() === 'Not delivered', 'one click on an option answered (core refused the archived card)');
    await shot(page, 'answer-failed-delivery', { note: 'answer refused by core (archived card): failed delivery state, retry' });
  }

  // ── 5b. A toast answered with one click, again on the archived card ──────
  // Toasts were turned on before the answer above, whose rebuild carries the
  // setting to the board; the hidden request then arrives as a new one.
  HIDDEN.delete(TOAST_TITLE);
  await refresh();
  {
    const toast = page.locator('.toast', { hasText: 'spike notes' }).first();
    await toast.waitFor({ timeout: 15_000 }).catch(() => {});
    const labels = (await toast.locator('.toast-action:not(.toast-more)').allTextContents()).map((t) => t.trim());
    expect(labels.join('|') === 'Keep them|Drop them|View request', `the toast shows the options, recommended first (${labels.join('|')})`);
    const primary = (await toast.locator('.toast-action-primary').first().textContent().catch(() => ''))?.trim();
    expect(primary === 'Keep them', `the recommended option is the toast's primary action (${primary})`);
    await toast.screenshot({ path: path.join(out, 'toast-one-click.png') }).catch(() => {});
    await shot(page, 'toast-options', { note: 'a toast with the options, the recommended one primary' });
    await toast.locator('.toast-action', { hasText: 'Keep them' }).click();
    await page.waitForTimeout(1500);
    expect(await page.locator('.toast', { hasText: 'spike notes' }).count() === 0, 'clicking an option closes the toast');
    const answered = await page.locator('.ibx-row', { hasText: 'spike notes' }).first().locator('.ibx-tag-failed').textContent().catch(() => '');
    expect(answered?.trim() === 'Not delivered', 'the toast click answered (core refused the archived card)');
  }
  // ── 5c. Several questions in one card, again on the archived card ────────
  // Its toast only opens it. Each step picks or skips, and Submit answers
  // sends them all at once (core refuses the archived card).
  HIDDEN.delete(MULTI_TITLE);
  await refresh();
  {
    const toast = page.locator('.toast', { hasText: 'Three decisions' }).first();
    await toast.waitFor({ timeout: 15_000 }).catch(() => {});
    const labels = (await toast.locator('.toast-action:not(.toast-more)').allTextContents()).map((t) => t.trim());
    expect(labels.join('|') === 'View request', `a request with questions toasts View request only (${labels.join('|')})`);
    expect(((await toast.textContent().catch(() => '')) ?? '').includes('3 questions · '), 'its toast says how many questions');
    await toast.screenshot({ path: path.join(out, 'toast-questions.png') }).catch(() => {});
    await shot(page, 'toast-questions', { note: 'a request with questions: the toast counts them and offers View request' });
    await toast.locator('.toast-action', { hasText: 'View request' }).click();
    await page.waitForTimeout(800);
    const card = page.locator('.ibx-detail-pane .ibx-detail');
    const progress = async () => (await page.locator('.ibx-progress-text').textContent().catch(() => ''))?.trim();
    expect(await progress() === 'Question 1 of 3', `View request opens the first question (${await progress()})`);
    const ids = await page.locator('.ibx-detail-pane .ibx-option').evaluateAll((els) => els.map((e) => e.dataset.optionId));
    expect(ids[0] === 'flag', `the recommended option leads the step (${ids.join(',')})`);
    await page.mouse.move(0, 0);
    await card.screenshot({ path: path.join(out, 'card-questions-step1.png') }).catch(() => {});
    await shot(page, 'questions-step-1', { note: 'question 1 of 3: its body, the recommended option first and tagged, a note box, Back/Skip/Next' });
    await page.locator('.ibx-detail-pane .ibx-option[data-option-id="flag"]').click();
    await page.waitForTimeout(200);
    expect(await progress() === 'Question 2 of 3', 'a click picks and moves on');
    await page.locator('.ibx-detail-pane .ibx-text').fill('Start at 60, then measure.');
    await page.locator('.ibx-detail-pane .ibx-option[data-option-id="ttl-60"]').click();
    await page.waitForTimeout(200);
    await shot(page, 'questions-step-3', { note: 'question 3 of 3, two answered (filled dots)' });
    await card.screenshot({ path: path.join(out, 'card-questions-step3.png') }).catch(() => {});
    await page.locator('.ibx-detail-pane .ibx-step-skip').click();
    await page.waitForTimeout(200);
    expect(/^Review/.test(await progress()), 'skipping the last question goes to the review');
    await page.mouse.move(0, 0);
    await card.screenshot({ path: path.join(out, 'card-questions-review.png') }).catch(() => {});
    await shot(page, 'questions-review', { note: 'review: each answer or Skipped, with Change, then Submit answers' });
    await page.locator('.ibx-detail-pane .ibx-submit').click();
    await page.waitForTimeout(1500);
    const failed = await rowTitled(page, 'Three decisions').locator('.ibx-tag-failed').textContent().catch(() => '');
    expect(failed?.trim() === 'Not delivered', 'Submit answers sent every answer at once (core refused the archived card)');
    await rowTitled(page, 'Three decisions').click();
    await page.waitForTimeout(300);
    await card.screenshot({ path: path.join(out, 'card-questions-answered.png') }).catch(() => {});
    await shot(page, 'questions-answered', { note: 'the sent answers, one per question, with the refused delivery and Retry' });
  }

  const after = JSON.parse(fs.readFileSync(configPath, 'utf8'));
  after.extensionSettings.needsyou.toastNotifications = false;
  fs.writeFileSync(configPath, JSON.stringify(after, null, 2));

  // ── 6. Needs clearing on their own → the Closed filter ─────────────────────
  STATUS.delete('e2e-perm');
  STATUS.delete('e2e-trust');
  await refresh();
  await page.waitForFunction(() => /Closed \(([2-9]|\d\d)\)/.test(document.querySelector('.ibx-filter[data-filter="closed"]')?.textContent ?? ''), null, { timeout: 15_000 }).catch(() => {});
  await page.waitForTimeout(500);
  await shot(page, 'queue-after-clear', { note: 'two status needs cleared: gone from the queue, counted under Closed' });

  // C1: the X closes the detail, and the next tick does not reopen it.
  await openRows(page).first().click();
  await page.waitForTimeout(200);
  const closeBtn = page.locator('.ibx-detail .ibx-close');
  if (expect(await closeBtn.count() === 1 && await closeBtn.getAttribute('aria-label') === 'Close', 'two panes: the detail has an X labelled Close')) {
    await closeBtn.click();
    await refresh();
    await refresh();
    await shot(page, 'detail-closed', { note: 'after the X: nothing selected, the hint in the right pane, two ticks later' });
    expect(await page.locator('.ibx-detail .ibx-d-title').count() === 0, 'the X clears the selection, and later ticks do not auto-select');
    expect(((await page.locator('.ibx-d-placeholder').textContent()) ?? '').includes('press n'), 'the right pane shows the hint');
    expect(await page.locator('.ibx-queue .ibx-row.ibx-selected').count() === 0, 'no row is selected');
    await page.keyboard.press('n');
    await page.waitForTimeout(200);
    expect(await page.locator('.ibx-detail .ibx-d-title').count() === 1, 'n selects the top item again');
    await page.keyboard.press('Escape');
    await page.waitForTimeout(200);
    if (await page.locator('.ibx-detail .ibx-d-title').count()) { await page.keyboard.press('Escape'); await page.waitForTimeout(200); }
    expect(await page.locator('.ibx-detail .ibx-d-title').count() === 0, 'Escape closes the detail too');
  }

  await showFilter(page, 'closed');
  expect(await pressedFilter(page) === 'closed', 'the Closed filter is pressed');
  const closedAges = await closedRows(page).locator('.ibx-row-age').allTextContents();
  expect(closedAges.length >= 2 && closedAges.every((a) => /^closed .+ ago$|^sending$/.test(a)), `closed rows say when they closed (${closedAges.join(', ')})`);
  expect(await openRows(page).count() === 0, 'Closed shows no open items');
  await shot(page, 'filter-closed', { note: 'the Closed filter: newest close first, each "closed Nm ago"' });
  const closedRow = closedRows(page).first();
  if (expect(await closedRow.count() > 0, 'cleared items appear under Closed')) {
    await closedRow.click();
    await page.waitForTimeout(300);
    await shot(page, 'resolved-readonly', { note: 'a closed item: read-only, with the X' });
    expect(await page.locator('.ibx-d-readonly button').count() === 0, 'a resolved item has no button row');
  }

  await showFilter(page, 'all');
  const allState = await inboxState(page);
  const firstClosed = await page.evaluate(() => [...document.querySelectorAll('.ibx-queue .ibx-row:not(.ibx-leaving)')].findIndex((r) => r.classList.contains('ibx-closed-row')));
  const lastOpen = (await openRows(page).count()) - 1;
  expect(allState.closed.length >= 2 && firstClosed === lastOpen + 1, `All: the open list, then the closed list (open ${lastOpen + 1}, closed ${allState.closed.length})`);
  await shot(page, 'filter-all', { note: 'the All filter: open items, a rule, then closed items' });
  await page.locator('.ibx-list-pane').evaluate((el) => el.scrollTo(0, 99999));
  await shot(page, 'filter-all-bottom', { note: 'the All filter scrolled to where the closed part starts' });

  // n from All switches to Open and selects the top item.
  await page.locator('.ibx-root').focus();
  await page.keyboard.press('n');
  await page.waitForTimeout(300);
  expect(await pressedFilter(page) === 'open', 'n from All switches to Open');
  await shot(page, 'filter-open', { note: 'the Open filter, after n from All: the top item selected' });

  // The choice is remembered per browser.
  await showFilter(page, 'closed');
  await page.reload();
  await page.waitForSelector('.ibx-root');
  await page.waitForTimeout(800);
  expect(await pressedFilter(page) === 'closed', 'the chosen filter survives a reload (localStorage)');
  await showFilter(page, 'open');

  // ── 7. Light theme, the same state ─────────────────────────────────────────
  await context.close();
  ({ context, page, refresh } = await openBoard({ theme: 'light' }));
  await refresh();
  await shot(page, 'light-board', { note: 'light: board' });
  await view(page);
  await refresh();
  await rowTitled(page, 'Card form').click();
  await page.waitForTimeout(300);
  await shot(page, 'light-decision', { note: 'light: decision detail' });
  await rowTitled(page, 'API error').click().catch(() => {});
  await page.waitForTimeout(300);
  await shot(page, 'light-api-error', { note: 'light: high-urgency status item' });
  await rowTitled(page, 'Delete the caching spike').click().catch(() => {});
  await page.waitForTimeout(300);
  await shot(page, 'light-failed-delivery', { note: 'light: the failed delivery, its tag and the archived session named' });
  await showFilter(page, 'closed');
  await closedRows(page).first().click().catch(() => {});
  await page.waitForTimeout(300);
  await shot(page, 'light-filter-closed', { note: 'light: the Closed filter with a closed item open' });
  await showFilter(page, 'all');
  await page.locator('.ibx-list-pane').evaluate((el) => el.scrollTo(0, 99999));
  await shot(page, 'light-filter-all', { note: 'light: the All filter where the closed part starts' });
  await context.close();

  // ── 8. Phone width ─────────────────────────────────────────────────────────
  ({ context, page, refresh } = await openBoard({ width: 375, height: 812 }));
  await view(page);
  await refresh();
  await shot(page, 'narrow-list', { note: '375px: the list, with the filters in the head' });
  await rowTitled(page, 'Card form').click();
  await page.waitForTimeout(300);
  await shot(page, 'narrow-detail', { note: '375px: the detail, with Back' });
  expect(await page.locator('.ibx-detail .ibx-close').count() === 0 || !(await page.locator('.ibx-detail .ibx-close').isVisible()), '375px: no X, Back does its job');
  await page.evaluate(() => document.querySelector('.ibx-detail-pane')?.scrollTo(0, 99999));
  await shot(page, 'narrow-detail-bottom', { note: '375px: the detail scrolled to its actions' });
  await page.locator('.ibx-back').click();
  await page.waitForTimeout(200);
  await showFilter(page, 'closed');
  await shot(page, 'narrow-filter-closed', { note: '375px: the Closed filter' });
  await closedRows(page).first().click().catch(() => {});
  await page.waitForTimeout(300);
  await shot(page, 'narrow-closed-detail', { note: '375px: a closed item, with Back' });
  await context.close();

  // ── 9. The README's screenshot (docs/notes/needs-you.png) ──────────────────
  // 1600 × 825 at 1.25×, small enough for the gate's 1 MB limit. A decision is
  // selected, so it shows the context, the options and the note box.
  // `E2E_README=1 e2e/run.sh` copies it over docs/notes/needs-you.png.
  ({ context, page, refresh } = await openBoard({ width: 1280, height: 660, scale: 1.25 }));
  await view(page);
  await refresh();
  await rowTitled(page, 'Card form').click();
  await page.waitForTimeout(300);
  await page.mouse.move(0, 0);
  await page.screenshot({ path: path.join(out, 'readme.png') });
  notes.push('readme.png: the README screenshot (decision selected, Dark)');
  console.log('shot: readme.png');
  await context.close();
} catch (err) {
  failures.push(`walk-through stopped: ${err.message.split('\n')[0]}`);
  console.error(err);
} finally {
  await browser.close();
}

const errs = [...new Set(consoleErrors)];
if (errs.length) notes.push(`(console errors: ${errs.join(' || ')})`);
expect(!errs.length, `no console errors${errs.length ? `: ${errs.join(' || ')}` : ''}`);
fs.writeFileSync(path.join(out, 'INDEX.txt'), `${notes.join('\n')}\n`);
console.log(`e2e: ${shotNo} screenshots in ${out}`);
if (failures.length) { console.error(`e2e: ${failures.length} failed expectation(s)`); process.exit(1); }
