# Contracts

What the backend promises to Deplao and to the app's own page. Keep this file true: the page is built from it.

## 1. Deplao → backend (`aiProviders`)

Manifest `contributes.aiProviders`: `chatgpt`, `claude`, `antigravity`, `gia-lap`. All but `antigravity` are
`sharedUse: true`: sharing with employees and API keys is decided by the app setting `shareWithOthers` (default off), not
by the manifest flag, so the owner can switch it on (design decision "khoá mặc định, chủ máy bật được"). `antigravity` is
`sharedUse: false`: Google's terms keep a plan to its owner, so Deplao refuses employees and API keys there, and the engine
refuses them again whatever `shareWithOthers` says.

| Export | Behaviour |
|---|---|
| `complete(req, ctx)` | `req` = Deplao `PluginAiCompleteRequest` (`requestId`, `model`, `messages`, `maxTokens`, `temperature`, `origin`, `deadlineMs`). Resolves `{ text, model, usage: { input, output } }`. Rejects with an `Error` whose `code` is one of `AI_LIMIT`, `AI_AUTH`, `AI_NOT_ELIGIBLE`, `AI_UNAVAILABLE`, `AI_TIMEOUT`, `AI_BAD_REQUEST`, plus `retryAfterMs` for limits. |
| `status(ctx)` | `{ ready, account?, plan?, message }`, where `message` is the card text ("Hết lượt đến 14:30", "Đang tắt"...). |
| `models(ctx)` | `[{ value, label }]` of the connection; `[]` = provider default. |

Refusals by the app itself: `origin.feature` `employee` / `api` while sharing is off, or on `antigravity` →
`AI_NOT_ELIGIBLE`; connection switched off in the app → `AI_UNAVAILABLE`; manual pause → `AI_UNAVAILABLE`; limit pause or cap → `AI_LIMIT`
(+ `retryAfterMs`); queue full, waited > 120 s, ran past the run timeout or the deadline → `AI_TIMEOUT`.

## 2. Page → backend (`deplao.backend.call(name, params)`)

Every call resolves with the result below or rejects with an `Error` whose message is a Vietnamese sentence for the
user. Calls time out after 30 s on the Deplao side, so long work (Thử nhanh) returns an id and the page polls.

| Command | Params | Result |
|---|---|---|
| `overview` | none | `Overview` |
| `poll` | `{ cursor?: number }` | `{ cursor, reset, events: Event[] }` |
| `activity` | `{ provider?, feature?, status?, date?: 'YYYY-MM-DD', q?, cursor?, limit? (1-200, default 50) }` | `{ items: TurnSummary[], nextCursor: string \| null }` |
| `turn` | `{ id }` | `TurnRecord` (+ `live: true` while queued / running) |
| `limits` | none | `{ connections: LimitRow[] }` |
| `saveLimits` | `{ id, perHour?, perDay? }` (integers 0-100000, 0 = none) | `{ connections: LimitRow[] }` |
| `logs` | `{ level?: 'debug'\|'info'\|'warn'\|'error' (minimum), q?, cursor?, limit? (1-500, default 100) }` | `{ items: LogEntry[], nextCursor }` |
| `exportLogs` | `{ kind: 'logs'\|'requests', from, to }` (days) | `{ name, text, truncated }` (.jsonl, at most 5 MB) |
| `clearLogs` | `{ kind: 'logs'\|'all' }` | `{ deleted }` |
| `settings` | none | `{ settings: Settings, diskBytes }` |
| `saveSettings` | `{ patch }` (partial `Settings`) | `{ settings: Settings }` |
| `connectionAction` | `{ id, action: 'check'\|'login'\|'logout'\|'pause'\|'resume' }` | `{ card: Card, message: string \| null }` |
| `models` | `{ id }` | `{ models: [{ value, label }] }` |
| `tryNow` | `{ id, text (1-4000), model? }` | `{ turnId }` (follow it with `turn`) |
| `checkModel` | `{ id, model, effort?, work?: 'lookup'\|'deep' }` | `{ ok: true, model }` (the model that answered) or `{ ok: false, error }`; one tiny run, not queued, not recorded. `work` says which default an empty `model` stands for (Google Antigravity only) |
| `setup` | none | `{ connections: SetupRow[], assistantsKnown, done }` |
| `createAssistant` | `{ id }` | `{ id, name }` (Deplao assistant "<Connection> của tôi" on this provider) |
| `diagnostics` | none | object for "Sao chép chẩn đoán" (settings without paths, connection states, disk use, 50 latest warnings and errors) |

### Own support assistants and bound conversations

| Command | Params | Result |
|---|---|---|
| `cskhState` | none | `{ assistants: Assistant[] (+ selfTestValid, groups), groups: Group[], approvals: Approval[], blocks: { groupId, groupName, senderId, name, count, lockedUntil }[] }` |
| `saveAssistant` | `{ assistant }` (partial; `id` = update) | the saved assistant |
| `deleteAssistant` | `{ id }` | `{ deleted }` (refused while a group uses it) |
| `selfTest` | `{ id }` | `{ at, passed, configHash, missed[], ordinaryBlocked[], missingFolders[], files, probes[], ordinary[] }` |
| `previewAssistant` | `{ id }` | `{ files, bytes, missingFolders, folders: [{ shortName, description, tree[] }] }` |
| `listSubdirs` | `{ path }` (absolute) | `{ dirs: string[] }` two levels, build and dependency folders left out |
| `saveGroup` | `{ group }` | the saved binding (refused unless its assistant passed the self-test for its current config) |
| `saveGroups` | `{ groups: [group] }` (1 to 50) | the saved bindings: one form applied to several conversations; every one is checked before any is kept |
| `deleteGroup` | `{ id }` | `{ deleted }` |
| `decideApproval` | `{ id, send: boolean, text? }` | `{ sent }` (an edited text is filtered at customer level) |
| `clearBlocks` | `{ groupId, senderId }` | `{ cleared }`: forgets the person's refused questions and unlocks them |
| `accounts` | `{}` | Deplao's `listAccounts` |
| `groupList` | `{ accountId, q?, kind? }` | `{ groups: [{ id, name, type, channel, avatar, hasAvatarFile, lastAt }] }`: Deplao's `listGroups`, or with `kind: 'user'` the 1:1 chats of `listConversations` (never the account's own chat); 200 most recent or matching `q`; `avatar` only as an https address |
| `groupAvatars` | `{ accountId, ids: string[], web? }` (40 at most) | `{ avatars: { id: "data:image/..." } }` through Deplao's `getConversationAvatar`; `web: true` adds https pictures through `getConversation` |
| `groupMembers` | `{ accountId, groupId }` | `{ members: [{ id, name, username, isBot, avatar, hasAvatarFile }] }` from Deplao's `listGroupMembers` (Telegram or Zalo shape); `avatar` only as an https address |
| `groupMemberAvatars` | `{ accountId, groupId, ids: string[] }` (40 at most) | `{ avatars: { id: "data:image/...;base64,..." } }` through Deplao's `getGroupMemberAvatar` (needs a Deplao that has it); missing ones left out |

Assistant: `{ id, name, description, connection: claude|antigravity|chatgpt|gia-lap, model, deepModel, effort, deepEffort, rules (the "Hướng dẫn cho AI"), folders: [{ shortName, path, description, modules[],
moduleNames{}, mode, exclude[] }], exclude[], bannedWords[], maskPersonalData, webSearch, limits: { turnsPerDay, stepsPerTurn,
minutesPerTurn }, task: { erpProjectId, notesDir }, paused, selfTest }`. Group: `{ id, channel, accountId, threadId, topicId,
name, conversationType: group|user, assistantId, trigger: all|mention|command, mentionName, everyoneCanCall, botName, groupType: internal|customer, replyAccountId, batchSeconds,
roles: { senderId: customer|cskh|it|owner }, memberNames, progress: off|short|detailed, approval, language: ""|vi|en|zh-CN, paused }`
Roles: `customer` = Customer, `cskh` = Customer care, `it` = Technical, `owner` = Owner (the ids stay, the labels are what people see). (`language` "" = the app's language, for what the bot posts in the group). `task.notesDir` must be a full path outside the project folders.
`effort` / `deepEffort`: "" (the model's default) or low|medium|high|xhigh|max, passed to Claude Code as `--effort`; unused by
Google Antigravity, whose model names carry the level ("gemini-helium-high"). `botName`: the
name the bot signs with in that conversation ("🤖 Bot hỗ trợ"), "" = the assistant's name. `everyoneCanCall` (only with trigger `mention`):
members without a role who call the bot (tag, reply to it, command) count as `cskh` (customer care; `customer` in a customer group); off, or
with another trigger, only members with a role are heard. The one who asks always counts as a reader for gate 6.
A `conversationType: user` binding is a 1:1 chat bound like a group of two: its reader is the person on the other side
(the thread id; their role, else customer care or customer by group type), it has no topic, and it is always answered by the
account that reads it (`replyAccountId` is forced to ""); the account's own chat cannot be bound.

A turn gets what was said before its first message as context (`listMessages`): a 1:1 chat 24 hours / 30 messages / 4
pictures, a group 1 hour / 20 messages / 2 pictures, 6000 characters in all; the bot's own posts, the quoted message and
lines touching a banned topic are left out. A turn that goes on with the conversation's session only gets what came
after the last question. The case records these messages (each once), so a task shows them and attaches their pictures.

Claude Code and Google Antigravity read the project copy themselves and keep sessions (`READS_FOLDERS` in runtime.js);
ChatGPT and Giả lập answer each turn from the prompt alone. Claude Code opens the files with its own Read, Grep and Glob in
the copy's folder. Google Antigravity has no file access: it gets tools of the same names from `lookup.js`, an MCP server
inside this app (127.0.0.1, a new port and key per question) that knows the copy ("app/src/...") and what came with the
question ("_dinh-kem/..."), never a path of the machine. A picture or PDF over 9,000 bytes comes back as text: `Read`
returns what a second AI session saw in it (`antigravity/viewer.js`), with `question` its answer about a detail. The first 4
of a question are looked at in advance, each file once; one that cannot be looked at is an error that tells the AI to say so.

One AI session per conversation (`cskh.convSessions`): every turn of a bound group or 1:1 chat, whoever asks,
resumes it while it is fresh (idle under 24 hours, under 40 turns); the turns of one conversation run one after another.
Antigravity's are saved as `agy:<conversation id>`: a session is only resumed by the connection that made it, so an
assistant moved to another connection starts a new one.
A stale session, one closed by `/xong` (for everyone) or one replaced is never resumed again, not even by a reply to
one of its answers.

The answer: a natural reply, then a line "[NỘI BỘ]" and the notes only the app reads (LOẠI, ĐỘ CHẮC, TÓM TẮT, THÔNG TIN
ĐÃ CÓ, CẦN HỎI THÊM, KỸ THUẬT, TASK). The group gets "🤖 <bot name>" and the reply (markdown made plain), plus the
technical part and the task line when gate 6 allows technical staff; the progress message is edited into that answer (a long one
goes on in replies). An answer in the older labelled form still works: its "TRẢ LỜI KHÁCH" part is the reply.

Length: the prompt sizes the reply by what the question needs (1-3 short sentences by default, yes/no opens with the
verdict, how-to 4 steps, a bug: one lead and at most 2 questions, feature logic 4 bullets), one idea per line with the
conclusion first, nothing the asker did not need, and answers only the message that called the bot. What is posted goes
through `oneIdeaPerLine`: a line over 100 characters holding several sentences is split at its sentence ends, and
"1) a 2) b" written inline becomes one item per line. A reply over its budget (380 characters or 4 lines as posted; 700 characters or 6 lines for logic and "why"
questions; none when the question asks for detail in words, or /sau) is written again once on the same session without tools (`shortenPrompt`); the notes
of the first answer stay (`withReply`). The turn records `shortened`.

Learning (memory.js): the notes "GHI NHỚ" (at most 3 lines) and "KIẾN THỨC" (at most 2) after "[NỘI BỘ]". Each turn adds
the new notes (dated, one per sentence, a note on the same subject replacing the older one, phones and emails masked,
machine paths and secrets dropped) and one line
"asker: question → summary" to the conversation's file `cskh-memory/<channel>_<account>_<thread>[_<topic>].md` ("## Điều cần
nhớ", 40 kept; "## Các lần hỏi gần đây", 20 kept). The file is keyed by the conversation, so a binding removed and made
again finds it. Facts wait in `cskh.knowledgePending` (100 kept) for the owner, except when the owner asked the bot to
remember ("ghi nhớ", "nhớ là", "lưu lại"): then they go straight into `assistants/<id>/knowledge.md`. Every turn's prompt
gets the assistant's knowledge (the newest 6000 characters) and the conversation's notes (30) and recent questions (10).
Page commands: `memory` / `saveMemory` { groupId, text }, `knowledge` / `saveKnowledge` { assistantId, text },
`decideKnowledge` { id, accept, text? }; `cskhState` also returns `memory` (counts per group) and `knowledgePending`.

When the asker is technical staff (`it`, or a member with role owner, not the reading account) and gate 6 keeps the technical part out of an
internal group, the prompt asks for KỸ THUẬT written as a task (position, short snippet, cause, fix) and the reading account
sends it to the asker in a private chat (`sendMessage` with `thread_type: "user"`): "🤖 <bot> · <group>", the question,
the task title or summary, the technical part at `it` level, the files read. The group answer then ends with
"📩 Chi tiết kỹ thuật đã nhắn riêng cho <name>." A private message the platform refuses leaves only the owner's note.

Each message id is handled once per group for 30 minutes: Deplao may report a message again (a Telegram replay that merges
a mention or a link preview, the echo of a send).

Messages of one person in a bound group: they wait `batchSeconds` after the last one, longer while the app reports that
person typing (`conversation.typing`, up to 60 s from the first), then make one turn. While that turn runs, what the same
person sends (not a command, not a reply to another case, not a quote of someone else's message) is checked like a
question (gates 2a, 2b) and handed to the
running lookup (`--input-format stream-json` of both CLIs): Claude Code reads it after its current step; Antigravity
finishes its answer first, then answers again with everything, and only that last answer is posted. One answer covers all
of it. A message that comes after the lookup ended starts the next turn of the same case on the same session, and so
does a message without a reply within 10 minutes of that person's last answer; `/xong` ends the case and the session.

The owner's own messages (from the account that reads the group) count as role `owner`. When the bot answers from that
same account (`replyAccountId` ""), they are questions only when they call the bot: a command, `mentionName`, or a reply
to the bot, whatever the trigger. The bot never reads its own messages back: its "🤖" signature, and the ids and texts it
posted in the last 10 minutes (refusals and command answers carry no signature).

Gate 6 counts everyone who reads the group (`listGroupMembers`, cached 10 minutes), not only the people given a role:
members without a role count as customer care in an internal group and as customers in a customer group; bots and the reply
account are left out, the reading account is the owner unless it has a role. Without the member list the roles decide.

Gate 2b (the AI classifier) judges by who asks: technical staff and the owner may ask how the code works, the others how the product
works and why (how a report or feature counts included); what the group sees still follows gate 6. Its refusals strike
only people below technical staff. The owner (the reading account, or role `owner`) is never struck and never locked out.

A message that replies to someone's message (not to one of the bot's answers) brings that message into the turn: read
again with `getMessage` (whole text, picture, video or file), the sender's name from the quote box (`quote.fromD`),
checked by gates 2a and 2b (a refusal caused by it strikes nobody), given to the AI as the quoted message and kept in the
case for the task. Quoting someone else's message starts a new case, even within 10 minutes of the last answer; quoting
one's own message continues it.

A Deplao assistant whose model is `assistant:<id>` (offered by `models`) answers Deplao features with that assistant's
rules first.

Connection ids: `chatgpt`, `claude`, `antigravity`, `gia-lap`. Features (`origin.feature`): `suggestions`, `chat`, `workflow`, `plugin`,
`employee`, `api`, `test` (Deplao's test button), `local` (this app's Thử nhanh).

### Shapes

```ts
type State = 'ready' | 'signed-out' | 'limit' | 'not-eligible' | 'unavailable' | 'paused' | 'off';

interface Card {            // one connection
  id: string; name: string; enabled: boolean; needsLogin: boolean;
  state: State; stateText: string;          // stateText is ready to show
  account: string | null; plan: string | null; model: string | null;
  canLogout: boolean; detail: string | null;                    // detail: path and version of the CLI
  usageUrl: string | null; installUrl: string | null;           // pages to open: plan usage, how to install the CLI
  quota: { window: '5h' | 'weekly'; used: number; resetAt: number | null }[];   // of the plan itself, percent used; [] = not known
  running: number; waiting: number; pausedUntil: number | null; usedHour: number; usedDay: number;
  today: { turns: number; errors: number; tokens: number; medianMs: number | null };
}

interface Overview {
  now: number;
  connections: Card[];
  running: TurnSummary[];                   // status 'running'
  waiting: number;
  today: { done: number; errors: number; fallback: number; medianMs: number | null };
  hourly: { at: number; turns: number; errors: number }[];   // 24 items, oldest first, `at` = start of the hour
  recent: TurnSummary[];                    // 10 latest of today, newest first
  cursor: number;                           // pass to poll
}

interface TurnSummary {
  id: string; kind: 'deplao' | 'local'; providerId: string; model: string;
  source: string;                           // "Gợi ý trả lời", "Workflow", "Ứng dụng khác · vn.acme.x", "Thử nhanh"...
  feature: string; assistantName: string | null;
  status: 'queued' | 'running' | 'done' | 'error';
  errorCode: string | null; errorLabel: string | null; errorMessage: string | null;
  fallbackHint: boolean;                    // Deplao answers with the assistant's fallback after this error (when one is set)
  received: number; started: number | null; done: number | null;
  waitMs: number | null; runMs: number | null;
  tokens: { input: number; output: number };
}

interface TurnRecord {                      // requests/<day>.jsonl line
  id; kind; providerId; model; answeredModel; requestId; source; priority: 'interactive' | 'background';
  origin: { feature; assistantId?; assistantName?; workflowId?; runId?; callerPluginId?; accountId?; threadId? };
  status; errorCode; errorMessage; providerError; retryAfterMs; fallbackHint;
  times: { received; started; firstToken; done };
  waitMs; runMs; tokens: { input; output }; charsSent;
  contentLevel: 'none' | 'short' | 'full';
  content: { sent: string | null; answer: string | null; full?: true; expired?: true };   // see §3
  steps: { at; kind: 'step' | 'progress'; text }[];
  providerRequestId; exitCode; sessionId;
}

interface LimitRow {
  id; name; perHour; perDay; usedHour; usedDay; pausedUntil: number | null; lastLimitAt: number | null;
  tokens30: { tokensIn; tokensOut; turns };  // last 30 days
}

interface LogEntry { at: number; level: 'debug' | 'info' | 'warn' | 'error'; area: string; msg: string; data?: object }

interface Event { seq: number; at: number; type: 'turn' | 'provider' | 'log'; data: TurnSummary | Card | LogEntry }

interface SetupRow {
  id; name; enabled; needsLogin; ready: boolean; state: State; stateText; installUrl: string | null;
  assistants: { id; name; enabled; ref; model; fallbackName: string | null }[] | null;   // null = Deplao could not list them
}

interface Settings {
  connections: Record<'chatgpt' | 'claude' | 'antigravity' | 'gia-lap', { enabled: boolean; model: string }>;
  contentLevel: 'none' | 'short' | 'full';  // default 'short'
  retentionDays: number;                    // 1-90, default 14
  shareWithOthers: boolean;                 // employees + API keys, default false; never reaches antigravity
  caps: Record<id, { perHour: number; perDay: number }>;   // 0 = no cap; default 200 / day, gia-lap none
  advanced: {
    concurrency: Record<id, number>;        // 1-8; defaults chatgpt 3, claude 1, antigravity 1, gia-lap 3
    runTimeoutSec: number;                  // 30-180, default 180
    claudePath: string; agyPath: string;    // '' = find it
    giaLapError: 'none' | 'limit' | 'auth' | 'unavailable' | 'timeout';
  };
}
```

## 3. Files in the plugin data folder

| Path | Content | Kept |
|---|---|---|
| `requests/<YYYY-MM-DD>.jsonl` | one `TurnRecord` per line (day the turn was received) | `retentionDays` |
| `content/<YYYY-MM-DD>.jsonl` | `{ id, sent, answer }` for turns saved at the "full" level | 3 days |
| `logs/<YYYY-MM-DD>.jsonl` | `LogEntry` lines | `retentionDays` |
| `antigravity-conversations.json` | `{ "<conversation id>": { after, tries } }`: conversations this app made the Antigravity CLI save, and from when each is removed again | until removed |
| `stats/<YYYY-MM>.json` | `{ "<YYYY-MM-DDTHH>": { "<providerId>": { turns, errors, tokensIn, tokensOut, durationMs } } }` | 13 months |

All day files together stay under 200 MB (oldest day removed first). Content levels: `none` keeps no text; `short`
keeps the first and last 500 characters of what was sent and of the answer with phone numbers, emails and long digit
runs masked (inline in the record); `full` keeps everything in `content/` only. Never stored at any level: access,
refresh and ID tokens, cookies, sign-in output, environment variables; command lines keep flags only.

Plugin storage keys: `settings`, `chatgpt.account`, `chatgpt.hostId`, `assistants`, `groups`, `cskh.probes`, `cskh.sessions`,
`cskh.last`, `cskh.cases`, `cskh.approvals`, `cskh.tasks`, `cskh.daily`, `cskh.inflight`, `cskh.convSessions`
(`{ "<group>": { sessionId, at, turns, askedAt, closed[] } }`). Secrets (`deplao.secrets`):
`chatgpt.tokens` only. `cskh.cases` = one entry per case (a question and the replies to the bot that continued it): its
turns with the messages (sender, time, text, kind and id of attached media) and the files read, kept 7 days, for the task.
Per assistant: `assistants/<id>/mirror/` (the read-only copy) and `mirror-manifest.json`; per turn: `turn-inputs/<turnId>/`
(deleted when the turn ends); per task: `task-files/<random>/` (pictures, videos and files of the case, deleted once
Deplao has copied them into the task).

After every message the bot posts in a group or chat (an answer, a refusal, a "chưa trả lời được" note) the plugin
calls `markConversationUnread { accountId: <reply account>, threadId, reason: "ai_reply" }` (permission `chat:manage`):
the answer goes out from the account itself, so without it the conversation turns read and the owner never sees it.
Deplao's setting (Cài đặt → Hội thoại → "AI trả lời xong thì để chưa đọc", on by default) decides; a failure is logged
once and costs nothing else.

Tasks (`createErpTask`, permission `erp:write`): made by the turn itself for a suspected bug of the product (LOẠI "nghi
lỗi", not "do nền tảng"); in groups below technical staff also when the lookup was cut short, and silently: the group only sees the
reply, the owner gets a private note and a notification. Title = the AI's task title (one line, no
markdown). Description = HTML for Deplao's task editor (Quill: `p`, `h3`, `ul`/`ol`, `blockquote`, `pre`, `strong`,
`em`; no inline code; every text escaped): summary, group, reporter, time, assessment, "Thông tin đã có", "Còn thiếu",
the conversation of the case, what the bot replied, technical note, files read, the AI session and how to reopen it. Attachments: the
newest 4 pictures, 2 videos and 2 files of the case (40 MB), named `photo-N` / `video-N`, passed by `file_path` inside the
plugin's own data folder (`task-files/`): Deplao accepts only that folder (or an `upload_id`) from a plugin and copies the
files into the task. Refused attachments → the task is made again without them. Then four checklist items (`addErpChecklistItem`). The same problem within 14 days (same
title, or shared files and a similar title) adds a comment to the open task (`addErpTaskComment`) instead of a new task.
The notes folder gets the same content as markdown.
