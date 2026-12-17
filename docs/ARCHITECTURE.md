# Architecture

```
Deplao AI feature ──► AIAssistantService (platform plugin) ──► plugin sandbox ──► aiProviders[id].complete
                                                                                   │
App page (ui/) ──► deplao.backend.call ──► commands ──────────────────────────────┤
                                                                                   ▼
                                                    Engine (backend/lib/engine.js)
                         ┌──────────────┬────────────────┬───────────────┬───────────────┐
                    settings.js     queue.js         turns.js        store.js        events.js
                    (storage)       (Scheduler)      (records)       stats.js        (live feed)
                                        │
                                 providers/ chatgpt.js · claude.js · giaLap.js
```

- **Engine** owns everything with state: settings (plugin storage), the Scheduler, the provider objects, today's turn
  summaries in memory, the provider status cache and the "notify once" state per connection. One Engine per backend
  process, created lazily by `backend/index.js`.
- **Scheduler** (`queue.js`) decides when a turn runs and why it does not: priority classes, capacity, caps, limit
  pauses with a probe, manual pause, wait / run timeouts with an AbortSignal. It has an injectable clock for tests.
- **Providers** share one interface (`status`, `models`, `login`, `logout`, `run({ request, signal, onEvent })`). They
  throw `AiError` with one of Deplao's six codes; `onEvent` feeds the turn's timeline (first token, steps, session id).
- **Records** (`turns.js`) are plain objects written once, when the turn ends, to `requests/<day>.jsonl`; the content
  level decides what text goes in (`privacy.js`). Full text goes to `content/<day>.jsonl`, kept 3 days.
- **Stats** (`stats.js`) are hourly buckets per connection, flushed every 10 s; they also restore the hour / day counts
  for the caps after a restart.
- **Live feed** (`events.js`): the page polls `poll` once a second while visible and refreshes only the part of the
  current view that changed.

Sync file I/O is deliberate: the backend runs in its own process and the files are small. Timers are `unref`ed so the
plugin process can exit cleanly.
