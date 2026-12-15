# Needs you — shared contracts

These contracts are the interface between workstreams. **Only the orchestrator changes this file.**
If a worker finds a problem here, it messages the orchestrator.

## 1. Identity & manifest

- Extension id: **`needsyou`**. The directory name, `package.json` `wranglerExtension.id` and the
  runtime manifest `id` must all match.
- Label `Needs you`. Description: "A triage queue of the decisions and actions your sessions need from you."
- **Internal names deliberately keep `inbox`:** the store (`host.stores.inbox`), the data file
  (`inbox.json`), the graph key (`graph.inbox`), the `inbox-*` message types, the `ibx-` CSS
  prefix and the file names. The skill is `needs-you` (renamed from `inbox` in 0.1.6). Only the extension id, and what must equal it
  (directory, `/ext/<id>/` asset paths, `#view=ext:<id>:…` routes, `ext:<id>` frame and event
  types), is `needsyou`.
- `engines.wranglerApi: "^2.1.0"` in both `package.json` and the manifest.
- `requires`, identical in both places:
  `["sessions:read", "tasks:read", "deliver", "board:rebuild", "schema:zod"]`. Nothing broadcasts: the client
  reads the graph, and handlers use `reply` only for errors. Don't request what isn't used.
- `defaultEnabled: true`.
- No runtime dependencies. Tool schema factories use `host.schema.z` (Zod 4).
  `package-lock.json` is mandatory; development dependencies include `happy-dom` and ESLint.
- Root `index.js` only re-exports `server/manifest.js`
  (`export { default, dir } from './server/manifest.js'`).
- Nothing may import `../index.js` or any agent-wrangler module (see wrangler-squared `AGENTS.md`,
  "Invariants & footguns").

### Manifest shape (written once by WS-1, fixed afterwards)

```js
export default {
  id: 'needsyou', label: 'Needs you', description, help, author: 'PortSwigger', defaultEnabled: true,
  engines: { wranglerApi: '^2.1.0' }, dir,
  requires: [...as above],
  stores: { inbox: (bag) => new InboxStore({ file: inboxFile(bag), getSettings: () => bag.settings?.all?.() ?? {}, log: bag.log }) }, // WS-1: bag.settings is a frozen { get, all } view
  tools: inboxTools,           // server/tools/index.js (WS-2)
  handlers: inboxHandlers,     // server/handlers/index.js (WS-1): [...read, ...answer, ...observe]
  graph: inboxGraph,           // server/graph.js (WS-1)
  session: lifecycleHooks,     // server/lifecycle.js (WS-5): { onArchive, onPurge }
  sweeps: inboxSweeps,         // server/sweeps.js (WS-5)
  settings: SETTINGS,          // §7, inline in manifest (WS-1)
  skills: ['needs-you'],       // skills/needs-you/SKILL.md (WS-2; was 'inbox' before 0.1.6)
  client: 'public/index.js',   // WS-4
  styles: 'public/styles.css', // WS-4
};
```

WS-1 confirms the exact `sweeps` entry shape (and how a store factory reads settings) against
agent-wrangler's `validateManifest` and the `todos` builtin, then records both in `AGENTS.md`.

## 2. Item model (`server/item.js`, WS-1)

```ts
type Kind   = 'decision' | 'approval' | 'question' | 'action' | 'blocked';
type Source = 'agent' | 'status';
type StatusCause = 'permission' | 'question' | 'trust' | 'sign-in' | 'update' | 'container' | 'api-error' | 'other';
type State  = 'open' | 'answered' | 'resolved';
type ResolvedReason =
  | 'delivered'           // agent item: answer reached the session
  | 'withdrawn'           // agent called withdraw_human_request
  | 'answered-elsewhere'  // up to 0.1.7 only (issue #1); kept so older items still read
  | 'status-cleared'      // status item: session left needs-you
  | 'dismissed'           // human dismissed
  | 'session-archived'
  | 'expired';            // agent item past expiresAt

interface Option { id: string; label: string; description?: string }  // id: /^[a-z0-9][a-z0-9-]{0,31}$/
interface Question {       // one independent decision in a request with several
  id: string;              // /^[a-z0-9][a-z0-9-]{0,31}$/, unique in the request
  title: string;           // 1..200 chars, single line
  body?: string;           // markdown, ≤4000 chars
  options: Option[];       // 2..6, exactly one label ending "(Recommended)" when asked
}
interface QuestionAnswer { questionId: string; optionId: string | null; text: string | null }  // both null: skipped

interface Item {
  id: string;               // 'ibx_' + 12 random hex
  source: Source;
  kind: Kind;               // 'blocked' iff source === 'status'
  sessionId: string;        // card id, never a liveSessionId
  taskId: string | null;
  title: string;            // 1..120 chars, single line
  body: string;             // markdown, 0..8000 chars
  options: Option[];        // 0..6; agent items only; empty when questions is not
  questions: Question[];    // 0, or 2..4 when asked; agent items only; never with options
  allowFreeText: boolean;   // always true after creation or normalization, including saved false values
  blocking: boolean;        // agent: default true; status: true
  urgency: 'normal' | 'high';
  dedupeKey: string;        // agent: `agent:<sid>:<key or id>`; status: `status:<sid>:<episode>`
  state: State;
  resolvedReason: ResolvedReason | null;
  resolvedNote: string | null;   // resolved only: why, in the closer's words (the agent's
                                 // withdraw reason), 1..200 chars, single line
  createdAt: number; updatedAt: number;  // epoch ms
  readAt: number | null;
  expiresAt: number | null;
  revision: number;         // 1 at creation; +1 on update, answer and close, never on markRead;
                            // missing in older files reads as 1
  answer: null | Receipt & {
    optionId: string | null; text: string | null; at: number;
    answers: QuestionAnswer[] | null;  // a request with questions: one per question, in order;
                                       // optionId and text are then null
    revision: number | null;  // the item revision the human answered
  };
  closeNotice: null | Receipt;  // resolved agent items closed unanswered as `expired` or
                                // `dismissed`: telling the session it closed without an answer
  status?: {                // status items only
    waitingFor: string | null;
    waitingReason: string | null;
    episode: string;
    cause: StatusCause;     // 0.1.2: set by reconcile's causeFor; missing/invalid → 'other'
  };
}
```

```ts
interface Receipt {                      // how one message is getting to the asking session
  delivery: 'pending' | 'sending' | 'delivered' | 'failed' | 'uncertain';
  deliveryError: string | null;          // ≤500 chars; also the reason a retry is waiting
  attempts: number;                      // every attempt, counted when it starts
  retries: number;                       // automatic retries scheduled
  attemptId: string | null;              // the attempt under way while 'sending'
  lastAttemptAt: number | null; retryAt: number | null;   // retryAt: when an automatic retry is due
  deliveredAt: number | null;
  deliveryMode: 'live' | 'dormant' | 'recovered' | null;  // recovered: the agent listed it itself
}
```

- **Unread:** `state === 'open' && readAt === null`. It only decides the row dot,
  never toast notifications, the order or the badge.
- **Needs action:** `state === 'open'`, or an `answered` item whose delivery is `failed` or
  `uncertain`. A `pending` answer waiting for an automatic retry needs nothing from the human.
- **Validation:** `validateAgentRequest(args) -> { ok, value | error }` and `normaliseItem(raw)`
  enforce every limit, and nowhere else does.

## 3. Store API (`server/store.js`, WS-1)

`host.stores.inbox` is an `InboxStore`. Methods are synchronous, persist atomically before
returning, and throw `Error` with a human-readable message on misuse. Callers then
`await host.rebuild()`.

```ts
class InboxStore {
  constructor({ file, now = Date.now, idGen, getSettings })
  snapshot(): Item[]                                     // deep copy, newest first
  get(id): Item | null
  openForSession(sessionId): Item[]
  findOpenByDedupe(dedupeKey): Item | null
  create(fields): Item                                   // fields per §2 minus id/state/timestamps/readAt/answer/resolvedReason
  update(id, patch): Item                                // open items only; in place; keeps id and readAt
                                                         // patch ⊆ { title, body, options, questions, allowFreeText,
                                                         //   blocking, urgency, expiresAt, status }, all validated as in create
  markRead(ids: string[]): number
  answer(id, { optionId?, text?, answers?, revision? }): Item   // open -> answered, delivery 'pending'; a revision
                                                         //   other than the item's throws CHANGED
  beginDelivery(id, channel = 'answer' | 'closeNotice'): string | null   // -> attempt id; persisted 'sending';
                                                         //   null if nothing to send or already sending
  finishDelivery(id, channel, attemptId, { delivery, deliveryError?, deliveryMode?, retryAt? }): Item | null
                                                         // null for a stale attempt; answer delivered -> resolved('delivered')
  markReceived(id): Item | null                          // answered -> resolved('delivered'), mode 'recovered'
  takeCloseNotices(sessionId): Item[]                    // pending/failed/uncertain notices -> delivered,
                                                         //   mode 'recovered'; returns those items
  setDelivery(id, { delivery, deliveryError? }): Item    // direct set, kept for tests; success -> resolved('delivered')
  resolve(id, reason, { note }?): Item | null            // idempotent; null if already resolved; note → resolvedNote
  resolveWhere(pred, reason): Item[]
  remove(ids: string[]): number
  // who may ask the human (see §8)
  canAskOverride(sessionId): boolean | null              // null = no override
  setCanAskOverride(sessionId, value: boolean | null): void
  forgetSession(sessionId): void                         // remove items + override (purge)
  rev(): number
}
```

- **Answers:** every agent request accepts standalone nonempty `text` instead of an option,
  or an optional note alongside a valid selected option. `allow_free_text` is accepted and
  boolean-validated for compatibility, but deprecated and ignored. New and normalized metadata
  have `allowFreeText: true`; existing saved `false` values do not restrict text replies.
  Invalid option ids are rejected even with text. Text is trimmed, blank notes become `null`,
  and non-blank text is limited to 4000 characters after trimming. An answer without a valid
  option or nonempty text is rejected.
- **Caps:**
  - 500 items in total; `create` first prunes the oldest resolved items, and throws if every item
    is open.
  - `maxOpenPerSession` open agent items per session (fallback 5); `create` throws past it.
- **Persistence:**
  - File: `<DATA_DIR>/inbox.json`, shaped `{ version: 1, items, canAsk: { [sessionId]: boolean } }`.
  - Writes: temp-file + rename.
  - `DATA_DIR`: `process.env.AW_DATA_DIR || ~/.agent-wrangler`.
  - Corrupt file: renamed `inbox.json.corrupt-<ts>`, and the store starts empty, logged once.
  - On load, an answer still `sending` (the server stopped mid-send) becomes `uncertain`, and a
    closure notice still `sending` becomes `pending`; the change is written back at once.

## 4. Graph contribution (`server/graph.js`, WS-1)

```js
graph: ({ host }) => ({ inbox: {
  rev,
  unread,     // open && readAt === null
  open,       // open + answered with a failed or uncertain delivery
  items,      // open + answered, then resolved updated < 24 h ago; ≤200, newest first
  sessions: { [sessionId]: { name, taskId, taskName, spawnedBy, canAsk, canAskOverride } },
  // listed: item sessions, every session with spawnedBy set, and each listed session's spawner (0.1.1, F4),
  // all with the same full entry shape.
  // canAskOverride: true | false | null (null = no override, the default applies) (0.1.1, F3).
}})
```

`canAsk` is the effective value from §8. The graph key `inbox` is not in core's
`RESERVED_GRAPH_KEYS` (checked 2026-11-03).

## 5. Control messages (client → server)

Handlers are `{ type, handler(msg, host, reply) }`. Each mutation ends with
`await host.rebuild()`. Errors are thrown, and the router turns them into an error toast.

| type | payload | owner | effect |
| --- | --- | --- | --- |
| `inbox-mark-read` | `{ ids: string[] }` (≤200) | WS-1 `handlers/read.js` | `store.markRead` |
| `inbox-dismiss` | `{ id }` | WS-1 `handlers/read.js` | `resolve(id,'dismissed')`; a status item stays dismissed for that episode only; an unanswered agent request sends its closure notice (§6) |
| `inbox-answer` | `{ id, revision?, optionId?, text? (≤4000) }` or, for a request with questions, `{ id, revision?, answers: QuestionAnswer[] }` | WS-2 `handlers/answer.js` | `store.answer`, then `deliverAnswer` (§6). With `revision`, refused if the request changed since. `answers` lists the questions answered, in any order; a missing one is skipped, and at least one must be answered |
| `inbox-retry` | `{ id, confirm? }` | WS-2 `handlers/answer.js` | re-deliver an `answered` item that is `failed`, `uncertain` (needs `confirm: true`) or waiting to retry |
| `inbox-set-can-ask` | `{ sessionId, allowed: boolean \| null }` | WS-2 `handlers/answer.js` | `setCanAskOverride`; `null` restores the default |
| `inbox-observe` | `{ sessions: ObservedSession[], complete: true }` | WS-3 `handlers/observe.js` | `reconcile(store, sessions, { settings, now })` → `{ opened, updated, resolved }` |

```ts
interface ObservedSession { sessionId: string; status: string; waitingFor: string | null; waitingReason: string | null; updatedAt: number | null }
```

`complete: true` means **every** non-archived session in the tab's graph is listed. Caps: ≤500
entries, strings ≤500 chars.

`inbox-set-can-ask` is only ever sent by the human's browser. No MCP tool or other path reaches it.

## 6. Answer delivery (`server/answer.js`, WS-2)

`deliverAnswer(host, store, id, { ready? }) -> Promise<Item>` queues the send behind any other
send to the same session (answers, retries, the sweep and a dismissal's notice share one queue per
session, so two pastes never overlap). When its turn comes it re-reads the item and sends only if
`ready(item)` still holds, then starts an attempt (`beginDelivery`, persisted as `sending`), calls
`host.deliver(item.sessionId, text)` and records the outcome (`finishDelivery`). It never throws
for a delivery failure. `host.deliver` resolves:

| result | recorded as | then |
| --- | --- | --- |
| `{ mode: 'live' \| 'dormant' }` | `delivered` | the item resolves as `delivered` |
| `{ mode: 'live' \| 'dormant', outcome: 'unknown', error }` | `uncertain` | it may not have landed: the human checks, and only an explicit resend (`confirm`) sends it again |
| `{ mode: 'error', outcome: 'rejected', error }` | `pending` + `retryAt` | nothing was sent (compacting, starting): retried automatically after 30 s, doubling to 10 min, at most 5 times, then `failed` |
| `{ mode: 'error', outcome: 'unknown', error }` | `uncertain` | as above |
| a throw | `uncertain` | it may have thrown after pasting |
| `{ mode: 'error', error }`, anything else | `failed` | the human retries (at most 5 attempts that were not automatic retries) |

An outcome for an attempt that is no longer the latest is dropped. The `delivery` sweep (every
15 s) sends, oldest first, every answer that is `pending` and due: one never attempted because
the server stopped first, or one waiting for an automatic retry. It never sends a closure notice.
`list_my_human_requests` returning an answered request marks it `delivered` with mode
`recovered`: the agent has read it.

Answer text:

```
[Needs you] The human answered your request "<title>" (<item id>).
Choice: <option label> (<option id>)        ← omitted when no option
Note: <free text>                           ← omitted when empty
```

For a request with questions, the first line is the same, then one numbered block per question in
the request's order (Hive's wording), and a last line when any was skipped:

```
1. <question title> [<question id>]
   Choice: <option label> (<option id>)     ← or "Answer: <text>" with no option,
   Note: <free text>                        ←    or "Skipped: not answered."
2. …
Skipped questions were not answered; ask again later only if you still need them.
```

An agent request closed without an answer as `expired` (the expiry sweep) or `dismissed` (the
human) gets a closure notice (`closeNotice`, a receipt). The host cannot send without waking:
`host.deliver` to a stopped or dormant card resumes it and launches a billed agent, and the session
projection cannot prove a card is live. So only the human's own act sends one through
`host.deliver`: `inbox-dismiss` calls `deliverCloseNotice(host, store, id)` once, like an answer.
Its outcome is recorded with the same receipt rules, except that a `rejected` send is `failed`, not
retried. Every other notice (an expiry, one cut off by a restart, one the dismissal could not
deliver) is handed to the agent with its next successful call to `request_human_input`,
`list_my_human_requests` or `withdraw_human_request`: `store.takeCloseNotices(sessionId)` marks
each `delivered` with mode `recovered`, and the result adds `closedWithoutAnswer: [{ id, title,
resolvedReason }]` (left out when empty) with the closure text in its lead. A withdrawal is the
agent's own act and an archived card refuses delivery, so neither gets one. Closure text:

```
[Needs you] Your request "<title>" (<item id>) closed without an answer: <it expired | the human dismissed it>.
No choice or approval was given. If you still need it, ask again with request_human_input; otherwise carry on without it.
```

Delivering an answer, or a dismissal's notice, to a dormant card wakes it, which launches the
agent. Nothing automatic (a sweep, a restart) ever sends a closure notice.

We deliberately do not use mail. Extension mail is sent as `ext:needsyou` and framed as an untrusted
peer message inviting a `send_message` reply to an address that isn't a session.

## 7. Settings (declared in the manifest by WS-1)

| key | type | fallback in code | consumer |
| --- | --- | --- | --- |
| `includeTransientApiErrors` | toggle | `false` | WS-3 |
| `maxOpenPerSession` | number, 1–20 | `5` | WS-1 store / WS-2 tool |
| `retentionDays` | number, 1–90 | `7` | WS-5 |
| `toastNotifications` | toggle | `false` | WS-4 client |

## 8. Who may ask the human (`server/can-ask.js`, WS-2)

`canAsk(host, store, sessionId) -> { allowed: boolean, spawnedBy: string | null }`:
1. A store override (`true`/`false`) wins.
2. Otherwise `allowed = !host.sessions.get(sessionId)?.spawnedBy`.

`spawnedBy` is always returned, so the refusal can name the spawner, or say the human turned
direct requests off when there is no spawner.

The human sets overrides from the card menu (WS-4 → `inbox-set-can-ask`). No agent can.

## 9. MCP tools (WS-2)

`request_human_input`, `withdraw_human_request`, `list_my_human_requests`. Each is
`handler({ host, caller }, args)` with no session parameter: `caller` is the card id. Schemas are
in `ws2-agent-requests.md`.

## 10. Client module exports (fixed so WS-3 and WS-4 can work in parallel)

- **`public/observer.js` (WS-3):** `export function startObserver(api) -> { update(graph), stop() }`.
  It sends only on change, plus on every `api.onConnect`.
- **`public/index.js` (WS-4):**
  - calls `startObserver(reg.api)` once, and `observer.update(graph)` from the view's `update` and
    the `card.pill` `update`, deduplicated by graph identity
  - doesn't touch the observer's internals

## 11. Deferred to v1.1 (do not build)

"Proceed unless vetoed" requests: `default_option` + `proceed_after_minutes` on
`request_human_input`, with a countdown in the queue. This is an item-model change, so it waits
until v1 ships.

## 12. Events

None in v1 (no `events` capability). v1.1 adds `ext:needsyou:attention` (overview §8).
