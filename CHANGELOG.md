# Changelog

## [0.2.0] - 2026-12-23

- New connection: Google Antigravity, through the user's own `agy` CLI (1.6.0 or newer) and their Google plan (free, AI
  Pro, AI Ultra). It serves every Deplao AI feature, and bound conversations with it read the project folders like with
  Claude Code: pictures and files of the chat, messages added during a lookup, one session per conversation, step and
  time limits, the shorter rewrite. Only the owner of the plan can use it (Google's terms), whatever the sharing
  setting says.
- Pictures and PDF files of a bound conversation on Google Antigravity are looked at by an AI session of their own, which
  tells the lookup what they show and answers its questions about them: the CLI does not pass them on to the model.
- Its card shows what is used of the plan (5-hour and weekly limits) and when each is full again. Without a chosen model
  the app picks one the plan offers for the kind of work; bought credits are never spent.
- The CLI saves every run on disk: the app removes the conversations it made, never the user's own.
- A connection whose program is missing has a "Cách cài" button, and one that is switched off no longer starts its CLI
  for the overview.
- Security: "@" followed by a file path in a message made Claude Code attach that file of the computer to the turn, also
  from outside the project folders. Such mentions no longer open anything.
- A Vietnamese letter that a CLI sent in two pieces no longer turns into "�" in an answer.
- Technical staff see plain constants of the code ("MAX_RETRY = 7") in answers and notes: they were hidden like
  passwords. Names that may stand for a secret stay hidden, and so does everything else that was.
- Assistant form: choosing another connection clears the model and effort picked for the previous one, and "Kiểm tra" on
  a default model tests the default of that connection.

## [0.1.1] - 2026-12-18

- An expired Claude Code sign-in ("Failed to authenticate: OAuth session expired and could not be refreshed") is now
  reported as a sign-in problem: no useless retries, Tổng quan shows "Cần đăng nhập lại" with the sign-in button, and
  bound conversations get "kết nối AI cần đăng nhập lại" instead of "AI tạm không kết nối được".

## [0.1.0] - 2026-12-17

- Connections: ChatGPT through OpenAI "Sign in with ChatGPT" plan usage (Plus, Pro); Claude Code through the user's own
  CLI and plan sign-in; "Giả lập" for trying workflows and the pages without spending a plan.
- One queue for every AI turn: interactive work first, per-connection concurrency, 50 waiting at most, 120 s wait and
  180 s run limits, caps per hour and day, a pause after a plan limit with one probe, one Deplao notification per new
  problem.
- Monitoring page: five tabs: Tổng quan (getting started, connections with their limits, today, pending approvals), Trợ lý, Hội thoại gắn (bound conversations), Hoạt động (AI turns with the turn drawer, and Log), Cài đặt (saved on change).
- Records, technical log and hourly stats in the app's data folder; content saved short and masked by default; retention
  14 days and 200 MB.
- Own support assistants for bound conversations: instructions for the AI, several read-only project folders shown to the AI by short names only, a
  masked read-only mirror synced before every turn, self-test of 50 probing questions before a conversation can be bound.
- Bound conversations (groups, topics and 1:1 chats): routing by group and topic, member roles and the exposure of the lowest role present, batching,
  pictures, video frames and text files, gates enforced by the app (patterns, AI classifier, output filter, probing lock),
  replies under the original message, progress modes, commands, approval queue for groups with customers, tasks
  with notes and duplicate merging.
- English and Simplified Chinese translations, following Deplao's language (read again when it changes); what the bot
  posts in a group follows the group's own language setting.
- Live test fixes: a lookup that runs out of steps answers from what it read ("tra chưa hết") instead of failing;
  one message per failed turn; markdown-dressed labels are parsed; follow-ups keep the answer format; the classifier's
  guesses never lock a colleague; refused questions can be cleared
  on the Hội thoại gắn tab; quotes work when the reply account numbers messages differently; the reply account's own messages
  are never questions; tasks only for suspected bugs; task notes must sit outside the project folders.
- Live test fixes: words joined by "/" ("ngày/giờ") are no longer masked as paths, long plain paths are not keys,
  API addresses are masked for customer care and customers; bound-conversation turns follow their assistant's time limit (not the
  180 s of Deplao features); the answering model is the one that did the work (side calls of Claude Code ignored);
  a progress message cut off by a restart is closed with a note to ask again; editing an assistant in use re-runs its
  self-test, and its groups wait until it passes; phone numbers and emails inside project files are masked in the mirror; the
  classifier lets through platform-policy, pricing and data-safety questions (answers stay at policy level).
- Support answers aimed at gathering facts: LOẠI "do nền tảng" (Facebook, Zalo... side) apart from "nghi lỗi", a "THÔNG
  TIN ĐÃ CÓ" part that adds up the whole case, and a request for missing information is the whole customer message.
  Below technical staff the conversation no longer sees the summary, "chắc N%" on information requests, empty parts the AI marked "(để
  trống)", task lines or the /task hint (customer care cannot use it), and progress names only subfolders the owner named.
- Readable tasks: HTML for Deplao's task editor instead of markdown shown as one paragraph, the conversation of the
  case, pictures and videos as attachments, a real checklist, a comment on the open task when the problem comes again;
  tasks below technical staff are made silently, also when the lookup was cut short.
- A reply to the bot and the pictures sent with it (an album, a second photo) make one turn on the same session; before,
  each message started its own turn on that session.
- Questions sent in pieces: a person still typing (`conversation.typing`) keeps their batch open (up to 60 s), and what
  they send while the bot is looking goes into that running lookup (Claude Code `--input-format stream-json`), checked
  like a question first; one answer covers it all. Messages after the lookup ended continue the same case.
- LOẠI "đề xuất cải tiến": an improvement many users may need becomes a normal-priority task to review and decide, never
  a promise in the group.
- Model picker with versions (Sonnet 5.5, Opus 5.5, Fable 5.2...) or Claude Code's own picks, effort (low to max) for
  normal and /sau turns, and a "Kiểm tra" that runs one tiny turn; a model newer than the installed Claude Code says
  which version it needs. Each conversation can set the name the bot signs with ("🤖 Bot hỗ trợ").
- The owner can ask in a group where the bot answers from the owner's own account (before, every message of that account
  was ignored): only messages that call the bot (command, its name, a reply to it) count, its name is taken out of the
  question, and the bot recognises everything it posted lately so it never answers itself.
- The exposure rule counts every member of the group: people without a role count as customer care in internal groups, so a conversation where
  customer care staff read along never gets technical parts even when the asker is technical staff.
- Feature logic is answered, not refused: the classifier judges by who asks (technical staff and the owner may ask technical questions even
  where customer care read along), and how a report or feature counts, filters or why its numbers differ is a product question
  for everyone, a page address or the word "logic" included. Below technical staff the answer explains the business rules and causes
  in plain words, never code or how the system runs inside. The owner never gets a strike or a lock.
- Quoting someone's message and calling the bot ("@bot" alone is enough): the bot reads that message, its picture or
  video and who wrote it, checks it like a question (a refusal there strikes nobody), and treats it as a new case even
  right after another answer; quoting one's own message still continues the case.
- Group form: members show their name, @username and photo (Telegram photos through Deplao's `getGroupMemberAvatar`,
  initials on a colour until Deplao has it); Zalo members are listed too. New "Cả nhóm gọi được bot khi tag tên": in a
  group that answers when tagged, people without a role who tag the bot are answered as customer care (as customers in a group
  with customers); untagged messages, and groups that answer every message, stay limited to people with a role. Zalo
  members now count for that rule, and the one who asks always counts as a reader.
- One message, one turn: a message Deplao reports twice (a Telegram replay that adds the mention, the echo of a send)
  is handled once; a quoted question was answered twice before.
- One group setup for several conversations: the group form picks many groups (search without accents, group
  pictures, chips), saves the same settings to each (groups already linked keep their roles and get the new ones), and
  the member list switches between the groups picked; the topic is asked only for a single group. The group list shows
  each group's picture.
- 1:1 chats can be linked too (picker tab "Chat 1-1"): a 1:1 chat works like a group of two, the other person
  tags the bot (with "Cả nhóm gọi được bot" or a role) and is answered at their own level, always from the account
  that reads the chat.
- The bot reads what was said before the question (1:1 chats: 24 hours, 30 messages and 4 pictures; groups: 1 hour,
  20 messages and 2 pictures; never its own posts or lines touching a banned topic), so "xem lỗi khách vừa nhắn" works without
  quoting each message; a follow-up only gets what is new, and a task keeps the whole exchange with its pictures. An
  internal question with nothing to send a customer shows the answer itself instead of "Trả lời khách: (chưa có)".
- Answers read like a colleague in the chat: one message (the progress message turns into the answer) with the bot's
  name and a natural reply, short bullet points when a feature's logic needs explaining, a plain question when something
  is missing, a short reply to greetings and small talk (the classifier lets them through). No more "Trả lời khách",
  "chắc N%", summary or "Cần hỏi thêm" blocks, for technical staff either: kind, summary, known facts, open questions, technical part
  and task title come after a "[NỘI BỘ]" line only the app reads (tasks, the owner's private note). Markdown becomes
  plain text. Answers in the older labelled form still work.
- One Claude Code session per conversation, whoever asks: it remembers what was said, a turn that goes on only gets the
  messages since the last question, and the turns of a conversation run one after another. A new session after a day
  without messages, 40 turns or `/xong` (which now closes it for everyone); a closed session is never resumed by a reply.
  A message the context of a later turn read again is recorded in the case once.
- Shorter answers: 1-3 short sentences by default (yes/no opens with the verdict, how-to 4 steps, a bug: one lead and
  at most 2 questions, feature logic 4 bullets), only the message that called the bot is answered, and a reply over its
  budget (380 characters or 4 lines, 700 characters or 6 lines for logic) is written again once, shorter, on the same session without tools; the notes
  of the first answer stay. Asking for detail in words, or /sau, keeps it long. Replies are posted one idea per line
  (long lines split at sentence ends, inline "1) 2)" items on their own lines), conclusion first, nothing that was not
  asked.
- The bot learns, in markdown files the owner can read and edit: each conversation keeps notes (what people asked it to
  remember, conclusions of cases, what technical staff confirmed) and its recent questions, read again by every new session and kept
  when the group is linked again; each assistant has shared knowledge, filled by facts the AI proposes
  and the owner approves (or adds by telling the bot "ghi nhớ: …"). Notes line under each group, "Kiến thức" tab on the
  assistant.
- A technical staff member who asks for technical detail where customer care read along gets the technical part in a private chat, written as a task
  to copy (position, short snippet, cause, fix), sent from the account that reads the group; the group answer stays
  non-technical and says "📩 Chi tiết kỹ thuật đã nhắn riêng cho …". The owner still gets the private note.
- The classifier lets through questions about how a feature saves, updates, merges or picks data ("does a new phone
  number in a message become the default?"): that is feature logic, refused only when it asks for the data itself or
  for tables, columns and queries. The customer care exposure rule says the same.
