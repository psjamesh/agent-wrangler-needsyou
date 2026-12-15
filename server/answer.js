// Delivering the human's answer back into the asking session's prompt
// (docs/specs/01-contracts.md §6). Through host.deliver, not mail: extension
// mail is framed as an untrusted peer inviting a reply to a non-session address.

// The exact text the agent receives. The skill teaches agents to recognise the
// `[Needs you]` prefix, so this format is a contract: change it in §6 first.
export function answerText(item) {
  const lines = [`[Needs you] The human answered your request "${item.title}" (${item.id}).`];
  const { optionId, text } = item.answer ?? {};
  if (optionId) {
    const option = item.options.find((o) => o.id === optionId);
    lines.push(`Choice: ${option ? option.label : optionId} (${optionId})`);
  }
  if (text) lines.push(`Note: ${text}`);
  return lines.join('\n');
}

// Why a request closed, as the closure notice says it (contracts §6).
const CLOSED_BECAUSE = { expired: 'it expired', dismissed: 'the human dismissed it' };

export function closeNoticeText(item) {
  return [
    `[Needs you] Your request "${item.title}" (${item.id}) closed without an answer: ${CLOSED_BECAUSE[item.resolvedReason] ?? item.resolvedReason}.`,
    'No choice or approval was given. If you still need it, ask again with request_human_input; otherwise carry on without it.',
  ].join('\n');
}

export const MAX_AUTO_RETRIES = 5;
const RETRY_BASE_MS = 30_000;
const RETRY_MAX_MS = 10 * 60_000;
export const retryDelay = (retries) => Math.min(RETRY_BASE_MS * 2 ** retries, RETRY_MAX_MS);

// host.deliver's result -> the outcome to record. `outcome: 'rejected'` means
// nothing was sent (the agent was compacting or starting), so it is retried;
// `outcome: 'unknown'` means it may or may not have landed, so it is not.
export function classifyDelivery(result) {
  const error = typeof result?.error === 'string' && result.error ? result.error : null;
  if (result?.mode === 'live' || result?.mode === 'dormant') {
    if (result.outcome === 'unknown') return { delivery: 'uncertain', deliveryError: error ?? 'Sent, but the session did not confirm it.' };
    return { delivery: 'delivered', deliveryMode: result.mode };
  }
  if (result?.mode === 'error') {
    if (result.outcome === 'rejected') return { delivery: 'retry', deliveryError: error ?? 'The session was not ready.' };
    if (result.outcome === 'unknown') return { delivery: 'uncertain', deliveryError: error ?? 'It may not have reached the session.' };
    return { delivery: 'failed', deliveryError: error ?? 'delivery failed' };
  }
  return { delivery: 'failed', deliveryError: 'host.deliver returned an unexpected result' };
}

// One queue per asking session, shared by every path that sends to it (an
// answer, a retry, the sweep, a closure notice): two pastes into one terminal
// at once can fuse into one prompt. Each job re-reads the item before sending.
const queues = new WeakMap();
function enqueue(store, sessionId, job) {
  let tails = queues.get(store);
  if (!tails) queues.set(store, (tails = new Map()));
  const run = (tails.get(sessionId) ?? Promise.resolve()).then(job);
  const tail = run.catch(() => {});
  tails.set(sessionId, tail);
  tail.then(() => { if (tails.get(sessionId) === tail) tails.delete(sessionId); });
  return run;
}

// A closure notice is news, not the human's answer: it never wakes a dormant,
// suspending or snoozed card, which would launch a billed agent. It waits for
// the session to be running.
export const HELD = 'The session is not running; it will be told when it runs again.';
export function sessionRunning(host, sessionId, now) {
  let s;
  try {
    s = host.sessions.get(sessionId);
  } catch {
    return false;
  }
  return Boolean(s && !s.archived && s.status != null && s.dormant === false && !s.suspendPending
    && !(Number.isFinite(s.snoozedUntil) && s.snoozedUntil > now));
}

function attempt(host, store, id, channel, text, ready) {
  const queued = store.get(id);
  if (!queued) throw new Error('unknown inbox item');
  return enqueue(store, queued.sessionId, async () => {
    const item = store.get(id);
    if (!item || !ready(item)) return item;
    if (channel === 'closeNotice' && !sessionRunning(host, item.sessionId, store.now())) return store.holdDelivery(id, channel, HELD);
    const attemptId = store.beginDelivery(id, channel);
    if (!attemptId) return store.get(id);
    let result;
    try {
      result = await host.deliver(item.sessionId, text);
    } catch (err) {
      // It may have thrown after pasting, so the text may already be there.
      result = { mode: 'error', outcome: 'unknown', error: String(err?.message ?? err) };
    }
    const outcome = classifyDelivery(result);
    if (outcome.delivery === 'retry') {
      const { retries } = store.get(id)[channel];
      Object.assign(outcome, retries < MAX_AUTO_RETRIES
        ? { delivery: 'pending', retryAt: store.now() + retryDelay(retries) }
        : { delivery: 'failed' });
    }
    return store.finishDelivery(id, channel, attemptId, outcome) ?? store.get(id);
  });
}

export const isDue = (r, t) => r?.delivery === 'pending' && (r.retryAt ?? 0) <= t;

// One delivery attempt for an `answered` item -> the item afterwards. A
// failure is recorded on the answer, never thrown: a refusal waits for the
// human's Retry, a session that was not ready is retried automatically, and a
// send that may or may not have landed waits for the human to check.
// `ready(item)` is checked again when the item's turn in its session's queue
// comes; by default the answer must still be waiting to be sent.
export async function deliverAnswer(host, store, id, { ready } = {}) {
  const item = store.get(id);
  if (!item) throw new Error('unknown inbox item');
  if (item.state !== 'answered') throw new Error(`this request is ${item.state}, not answered`);
  const check = ready ?? ((i) => isDue(i.answer, store.now()));
  return attempt(host, store, id, 'answer', answerText(item), (i) => i.state === 'answered' && check(i));
}

// Tells the asking session that its request closed without an answer, once
// it is running.
export async function deliverCloseNotice(host, store, id) {
  const item = store.get(id);
  if (!item?.closeNotice) return item;
  return attempt(host, store, id, 'closeNotice', closeNoticeText(item), (i) => i.state === 'resolved' && isDue(i.closeNotice, store.now()));
}
