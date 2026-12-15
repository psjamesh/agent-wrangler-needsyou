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

async function attempt(host, store, id, channel, text) {
  const attemptId = store.beginDelivery(id, channel);
  if (!attemptId) return store.get(id);
  let result;
  try {
    result = await host.deliver(store.get(id).sessionId, text);
  } catch (err) {
    result = { mode: 'error', error: String(err?.message ?? err) };
  }
  const outcome = classifyDelivery(result);
  if (outcome.delivery === 'retry') {
    const { retries } = store.get(id)[channel];
    Object.assign(outcome, retries < MAX_AUTO_RETRIES
      ? { delivery: 'pending', retryAt: store.now() + retryDelay(retries) }
      : { delivery: 'failed' });
  }
  return store.finishDelivery(id, channel, attemptId, outcome) ?? store.get(id);
}

// One delivery attempt for an `answered` item -> the item afterwards. A
// failure is recorded on the answer, never thrown: a refusal waits for the
// human's Retry, a session that was not ready is retried automatically, and a
// send that may or may not have landed waits for the human to check.
export async function deliverAnswer(host, store, id) {
  const item = store.get(id);
  if (!item) throw new Error('unknown inbox item');
  if (item.state !== 'answered') throw new Error(`this request is ${item.state}, not answered`);
  return attempt(host, store, id, 'answer', answerText(item));
}

// Tells the asking session that its request closed without an answer.
export async function deliverCloseNotice(host, store, id) {
  const item = store.get(id);
  if (!item?.closeNotice) return item;
  return attempt(host, store, id, 'closeNotice', closeNoticeText(item));
}
