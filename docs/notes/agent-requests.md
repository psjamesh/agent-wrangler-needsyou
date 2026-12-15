# Agent requests: tools, answers, who may ask (WS-2)

The non-obvious decisions behind `server/tools/`, `server/answer.js`,
`server/can-ask.js`, `server/handlers/answer.js` and `skills/needs-you/`.

## `request_human_input`

- **The order of checks:** identity → canAsk → validate → dedupe update → create.
  The store's `maxOpenPerSession` setting is the only per-session limit. Dedupe
  updates work at the cap; answering or withdrawing a request frees its slot.
- **A dedupe update replaces the request wholesale**: title, body, options,
  questions and the rest, except `kind`, which can't change. So a re-ask can
  turn a request with options into one with questions, or back. It keeps the item's id and read
  state, so the human isn't notified again.
- **The result** is `structuredContent: { id, state, blocking, updated }` plus
  a lead line. A blocking request is told to end its turn. A non-blocking one
  is told to "carry on with work that does not depend on it".
- **`withdraw_human_request` needs a `reason`.** Without one, a closed request
  only said "withdrawn by agent", and the human couldn't tell whether they had
  answered it or the agent had given up. The reason is stored as the item's
  `resolvedNote` and shown after the closed label. It is required, not
  optional, so agents can't skip it; an agent that calls with only an `id` gets
  an error naming the missing `reason` and retries.
- `list_my_human_requests` returns `{ requests: [...] }`, since
  structuredContent must be an object. It lists only the caller's agent items.
- **The tool description is not how agents find the tool.** Agent Wrangler
  measured a tool description alone at 0/6. The `needs-you` skill and its
  WRANGLER.md nudge are what make agents call it. The description says plainly
  what the tool is *not* for.
- **Host-provided Zod 4.** Tool schema factories use `host.schema.z` through
  `schema:zod` on host API `^2.1.0`; the extension has no runtime dependencies.
  `scripts/validate-manifest.mjs` serves them through the wrangler's real
  `buildMcpServer` on every run, and `scripts/dev-smoke.mjs` does it over the
  real `/mcp`. The manifest harness also checks validation limits and compares
  every listed schema with `server/tools/fixtures/input-schemas.json`, the
  pre-migration JSON Schemas including descriptions and nested constraints. Both check that `tools/list` keeps the schemas, that a valid call
  succeeds and that an invalid one is refused.

## Several questions in one request

- `questions` follows Hive's `hive_request_input` so that a request valid in
  Hive is valid here: 2-4 questions, each with a unique slug `id`, a one-line
  `title` (≤200), an optional markdown `body` (≤4000) and 2-6 options with
  exactly one label ending "(Recommended)". The tool schema's question object
  is strict, and `validateAgentRequest` also refuses unknown keys, so a typo
  fails loudly. Questions can't be combined with top-level `options`, and an
  `approval` can't have them: an approval is one yes-or-no.
- **The bundling rule is the skill's, not the server's.** The server can't
  tell whether two questions depend on each other. The skill and the tool
  description say to bundle only independent decisions and to ask a dependent
  one later.
- **The answer is one `answers` list, one entry per question, in the
  request's order.** A skipped question has `optionId` and `text` both null.
  `inbox-answer` may list only the questions answered, in any order; the store
  fills in the rest as skipped and refuses an answer that skips them all
  (dismiss the request instead). `optionId` and `text` are refused on a
  request with questions, and `answers` on one without.
- **Every answer goes in one delivery.** The text keeps the single-answer
  first line, then a numbered block per question in Hive's wording, and a last
  line when any was skipped. It is built from the stored item on every
  attempt, so retries, the sweep, **Send again** and a restart all resend the
  same text: `normaliseAnswer` keeps `answers` on load.
- `list_my_human_requests` lists a request's questions as `{ id, title }` and
  its answer's `answers`, so an agent recovering an answer gets all of it.

## Answers

- Every agent request accepts standalone nonempty text instead of a choice,
  or an optional note alongside a valid selected option. `allow_free_text` is
  a deprecated, ignored compatibility parameter; supplied values must still
  be boolean. New and loaded items normalize `allowFreeText` to `true`, so
  saved requests with `false` also accept text. Invalid option ids are rejected
  even with text, as are answers over 4000 characters or without a choice or
  nonempty text. Text is trimmed and blank notes become `null`.

- **Answers go back with `host.deliver`, not mail.** Extension mail is sent as
  `ext:needsyou` and framed as an untrusted peer message that invites a
  `send_message` reply to an address that isn't a session.
- The text starts `[Needs you] The human answered your request "<title>" (<id>).`,
  then `Choice:` and `Note:` lines, or one numbered block per question. The skill teaches agents that prefix, so
  the format is a contract (§6).
- **Answers carry the revision the human saw.** Every item has a `revision`
  that moves when the agent restates it (a dedupe re-ask), when it is answered
  and when it closes, but not when it is read. `inbox-answer` with a revision
  other than the current one is refused with "This request changed since you
  opened it", so an answer never applies to text the human did not see. A
  closed request is refused with why it closed. `revision` is optional, so an
  older tab still works; every frame this repo builds sends it.
- **Each delivery attempt is recorded before it is made.** `deliverAnswer`
  persists `sending` with an attempt id before awaiting `host.deliver`, so a
  restart mid-send is visible on the next load: the answer becomes
  `uncertain`, because it may already be in the session. An outcome for an
  attempt that is no longer the latest is dropped, and only one attempt runs at
  a time.
- **`host.deliver`'s `outcome` decides what failed means.** `live`/`dormant`
  with `outcome: 'unknown'` (sent, but no turn confirmed, or the woken
  terminal was not ready) and `error` with `outcome: 'unknown'` are
  `uncertain`, not delivered: up to 0.1.18 they counted as delivered and could
  be lost silently. `error` with `outcome: 'rejected'` (compacting, starting)
  sent nothing, so the `delivery` sweep retries it after 30 s, doubling to
  10 min, five times. Anything else is `failed` and waits for **Retry**.
  `uncertain` (also a thrown `host.deliver`) is never resent automatically:
  **Send again** sends `confirm: true`. Automatic retries don't count toward the human's five.
- **Listing is a receipt.** `list_my_human_requests` returning an answered
  request marks it delivered (`deliveryMode: 'recovered'`): the agent has the
  answer, so the human is not asked to resend it.
- **Closure notices.** An unanswered agent request that expires or that the
  human dismisses gets a short `[Needs you] … closed without an answer`
  message (contracts §6), with its own receipt on `closeNotice`. A blocking
  agent would otherwise wait for an answer that never comes. A withdrawal is
  the agent's own act and an archived card refuses delivery, so neither gets
  one; the closed item still says why it closed.
- **Nothing automatic sends a closure notice.** `host.deliver` to a stopped or
  dormant card resumes it and launches a billed agent, and the session
  projection cannot prove a card is live: a stopped card that captured exit
  output projects as `status: 'idle'`, not `dormant`. The host has no
  send-without-waking primitive. So only the human's dismissal sends a notice
  through `host.deliver`, once, as an answer would (the human acted). An
  expiry, a notice cut off by a restart and one the dismissal could not deliver
  wait for the agent's next successful Needs you tool call, whose result
  carries them (`takeCloseNotices`, `closedWithoutAnswer`). The cost: an agent
  that never calls a Needs you tool again never hears of an expiry, so a
  blocking agent should still list its requests when it resumes. The queen
  ruled on 2026-12-15 that automatic notices must never wake a card.
- **One send at a time per session.** Answers, retries, the sweep and closure
  notices go through one queue per session (`enqueue` in `server/answer.js`):
  two concurrent pastes into one terminal can fuse into one prompt. A queued
  job re-reads the item and sends only if it still should (an answer's first
  send needs `attempts === 0`, a retry the attempt count it was clicked at).
- **A thrown `host.deliver` is `uncertain`**: the live path can throw after
  pasting.
- **Delivering to a dormant card wakes it**, which launches the agent. Keep that
  in mind when testing: `scripts/dev-smoke.mjs` delivers only to an archived
  card, which is refused.

## Who may ask

- `canAsk`: a store override (`true`/`false`) wins. Otherwise a session with
  `spawnedBy` is refused. `spawnedBy` is always returned, so the refusal can
  name the spawner, or say the human turned direct requests off.
- **The refusal is an order, not advice (0.1.1).** In the first spawned-worker
  test, refused workers retried the call once and then asked the human in chat;
  none mailed the spawner. The refusal now starts "Refused:" and gives one next
  step ("call send_message now (to: …)"), says not to call the tool again, and
  says the human won't see a question written in chat. `can-ask.test.js` pins
  both variants word for word, and `scripts/dev-smoke.mjs` checks the next step.
- Only `inbox-set-can-ask` changes an override, and only the human's browser
  sends it. No MCP tool reaches it.

## Compliance eval

The procedure is in [`testing.md`](testing.md#compliance-eval-ws-2). The
sessions must be started from the board, not by another session, or the eval
measures the routing path. First run (2026-11-03, Claude only): 3 of 3 raised
`request_human_input` before ending the turn. The Codex half is still to do.
The separate routing eval ([`testing.md`](testing.md#routing-eval-ws-2))
checks that helpers send their questions to their spawner.
