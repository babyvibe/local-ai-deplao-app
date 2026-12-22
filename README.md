# Deplao Connect AI (local-ai-deplao-app)

A [Deplao](https://deplaoapp.com) app that serves every Deplao AI feature (reply suggestions, the AI panel, workflow AI
nodes, other apps) from the ChatGPT, Claude Code or Google Antigravity plan the user already has, instead of an API key,
and shows what the AI is doing on a monitoring page with logs.

User guide (Vietnamese): [README.vi.md](README.vi.md). Contracts with Deplao and with the page: [docs/CONTRACTS.md](docs/CONTRACTS.md).
Architecture: [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).

## Status

| Part | State |
|---|---|
| Plugin frame: queue, records, logs, stats, retention, live feed, settings | done |
| Monitoring page, five tabs: Tổng quan (with limits), Trợ lý, Hội thoại gắn (bound conversations), Hoạt động (turns + log), Cài đặt | done |
| "Giả lập" connection (simulated answers and errors) | done |
| ChatGPT (Sign in with ChatGPT plan usage) | done (needs a real sign-in test per release) |
| Claude Code (`claude -p` with the user's own sign-in) | done (tested on Windows with CLI 2.1.159) |
| Google Antigravity (`agy -p` with the user's own sign-in) | done (tested on Windows with CLI 1.6.2, needs 1.6.0) |
| Own support assistants and bound conversations (Claude Code and Google Antigravity read the project folders; ChatGPT answers without reading them) | done |

## Requirements

- Deplao >= 26.11.3 with the `aiProviders` extension point (platform "Từ ứng dụng" for assistants).
- Node >= 20 for the tests and scripts (the backend itself runs inside Deplao and has no dependencies).

## Development

```bash
npm test                # unit tests (node --test, 2 at a time)
npm run validate        # manifest + JSON checks
node scripts/dev-preview.mjs 5791   # the page in a normal browser, real backend, in-memory Deplao
```

The preview serves `ui/` with a stand-in for Deplao's `/__deplao/sdk.js`; `POST /__simulate?n=20` runs 20 turns on the
"Giả lập" connection (switch it on in Cài đặt → Nâng cao first) so every page has data.

To try it in Deplao: Công cụ → Ứng dụng, API & Webhook → Phát triển ứng dụng → Thêm thư mục đang phát triển → this
folder. Then Tích hợp → Trợ lý AI → new assistant → "Từ ứng dụng" → one of this app's connections.

## Layout

```
deplao-plugin.json      manifest (id io.github.babyvibe.aitrenmay, runtime local)
backend/index.js        entry: aiProviders + commands for the page
backend/lib/            engine, queue, records, store, stats, privacy, settings, mapping, providers/, claude/, antigravity/,
                        cskh/ (support assistants and bound conversations)
ui/                     the page (plain scripts, CSP script-src 'self')
test/                   node --test
scripts/                validate-manifest, dev-preview
docs/                   CONTRACTS, ARCHITECTURE
```

## How each connection runs

**ChatGPT** (`backend/lib/providers/chatgpt.js`): OpenAI "Sign in with ChatGPT" plan usage for open-source local apps.
First sign-in registers the app (`client_id=dynamic_agent_client`, `agent_name_hint=Deplao`, a stable
`ext_agent_host_id`), loopback callback on `127.0.0.1`, PKCE, ID token checked against OpenAI's JWKS. Turns are
`POST https://api.openai.com/v1/responses` with `store: false`, `stream: true`, read until `response.completed`.
Tokens live only in `deplao.secrets`; refreshes are serialized; sign-out revokes the refresh token.

**Claude Code** (`backend/lib/providers/claude.js`): the user's own CLI, signed in with their plan. One process per turn
in an empty temp folder, prompt on stdin:

```
claude -p --output-format json --tools "" --max-turns 1 --disallowedTools "mcp__*" --strict-mcp-config --setting-sources project
       --no-session-persistence --disable-slash-commands --model <alias> [--system-prompt-file <tmp>]
```

The child environment drops every `ANTHROPIC_*` / `CLAUDE*` variable except `CLAUDE_CONFIG_DIR` (API keys, proxies,
model remaps and a parent Claude Code session would otherwise change who answers and who pays) and sets
`CLAUDE_CODE_DISABLE_CLAUDE_MDS=1`, `CLAUDE_CODE_DISABLE_AUTO_MEMORY=1`, `ENABLE_CLAUDEAI_MCP_SERVERS=false`, `DISABLE_AUTOUPDATER=1`: without them the CLI
adds the user's global CLAUDE.md, memory and account email to every turn. `CLAUDE_CODE_DISABLE_ATTACHMENTS=1` keeps
"@<path>" in a customer's message from attaching that file of the computer; the text sent also breaks such mentions
(`mapping.js` `breakFileMentions`), for CLI versions that do not know the variable. Stopping a turn kills the whole process tree
(`taskkill /T /F` on Windows, the process group elsewhere). Sign-in opens a terminal with `claude auth login`; the app
never signs Claude Code out and never reads its config folder.

**Google Antigravity** (`backend/lib/providers/antigravity.js`, `backend/lib/antigravity/`): the user's own CLI, unmodified,
through its documented headless mode. One process per turn in an empty temp folder, messages as JSON lines on stdin:

```
agy -p= --input-format stream-json --output-format stream-json --no-server --disable-slash-commands
    --agent deplao-answer|deplao-lookup [--model <slug>] [--conversation <id>] --settings <permissions>
```

What a run may do is in an agent file of that folder (`.agents/agents/<name>.md`): no built-in tools, and
`inheritMcp: false`, `inheritCustomizations: false`, `excludeDefaultComponents: true`, so the user's own MCP servers,
rules and skills never reach it. A plain turn gets no tools at all. A turn of a bound conversation gets one MCP server,
`cskh/lookup.js`: it runs inside this app on `127.0.0.1` with a new port and key for every question, and serves Read,
Grep and Glob over the assistant's project copy and the attachments, nothing else. `useG1Credits: false` keeps a turn
from spending bought credits. The child environment drops `GEMINI_*`, `GOOGLE_*`, `AGY_*`, `ANTIGRAVITY_*`,
`ANTHROPIC_*` and `CLAUDE*`, except the switch that says where the CLI keeps its sign-in.

Headless mode takes text only, and the CLI passes a picture from a tool result on to the model only up to about 10 KB. So
`antigravity/viewer.js` has pictures and PDF files looked at: one `agy acp` process per turn (the CLI's Agent Client
Protocol server), an agent without tools, one session per file, which writes down what it sees. `Read` returns that text;
its `question` argument asks the same session for a detail.

Without a chosen model the app picks one the plan offers for the kind of work (`WISHES` in the provider). The CLI saves
every headless run next to the user's own conversations: the app keeps a list of the ones it started
(`antigravity-conversations.json`) and removes them, plain turns right away, bound conversations 8 days after their last
turn. Sign-in opens a terminal with `agy login`; the app only asks `agy login --status`.

## Rules this app keeps

- Never uses `claude --bare` (it ignores the plan sign-in); never collects or stores Claude credentials; ChatGPT tokens
  only in `deplao.secrets`.
- Personal plans are not shared with employees or API keys unless the owner switches it on. Google Antigravity never is
  (`sharedUse: false`): [Google's terms](https://antigravity.google/terms) allow driving the unmodified CLI in headless
  mode and forbid sharing one person's plan, using its credentials elsewhere, or turning it into a raw model proxy.
- Logs never contain tokens, cookies or sign-in output; message text is masked and cut unless the owner picks "Đầy đủ".
- User-visible text is Vietnamese (translations later in `locales/`); developer text is English.

License: MIT.
