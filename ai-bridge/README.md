# APS AI Bridge: ChatGPT + Claude in one conversation

A small local web app for APS Solar Tech. Balaji types once; the message goes to ChatGPT and Claude, both replies appear in one shared thread, and the assistants can hand work to each other. The 10-stage editorial approval workflow is enforced by the app itself, not left to the assistants' good behaviour. It does not depend on Stark.

## Read this first: what it is and what it is not

**It does not sync your existing ChatGPT or Claude app chats.** Neither OpenAI nor Anthropic provides a supported API to read or write the conversations in chatgpt.com or claude.ai, and pulling them out with browser session cookies would break both platforms' terms and your account security. So this app talks to both through their official APIs instead:

| | Native app chat (chatgpt.com / claude.ai) | This app |
|---|---|---|
| ChatGPT | not connected (no API exists) | OpenAI API, model you choose |
| Claude | not connected (no API exists) | Anthropic API, `claude-opus-5-5` by default |

The assistants here do not see your Projects, memory or custom instructions from those apps. What they know comes from this app: their role prompts (`src/prompts.js`), the production status, the recent shared conversation and attachments. Paste anything important from the old chats into this app as a message or a text attachment.

**API usage is billed separately from ChatGPT Plus and Claude Pro/Max subscriptions.** You need API accounts with credit on platform.openai.com and console.anthropic.com. This app never buys credit or changes plans.

## Setup (on your computer)

Needs Node.js 22.13 or newer.

```bash
cd ai-bridge
npm install
cp .env.example .env
```

Fill in `.env` (it is git-ignored, never committed):

- `OPENAI_API_KEY`: from platform.openai.com, API keys
- `APS_OPENAI_MODEL`: the OpenAI model to use, as listed in your OpenAI account
- `ANTHROPIC_API_KEY`: from console.anthropic.com, API keys

Check both connections (sends one tiny request to each, a few hundred tokens):

```bash
npm run check:live
```

Start it, then open http://127.0.0.1:8787

```bash
npm start
```

To try it without keys or cost, `npm run demo` runs with stand-ins that are clearly marked SIMULATED and say nothing factual.

## ChatGPT through your ChatGPT plan (no prepaid API credit)

By default ChatGPT runs on Balaji's ChatGPT plan through OpenAI's official **Sign in with ChatGPT** subscription sharing (plan usage is open to personal projects that run locally; the plan must be Plus or Pro). Run once:

```bash
npm run chatgpt:signin
```

It opens OpenAI's sign-in page; you sign in and approve plan usage yourself. The app receives an authorization code on `127.0.0.1` (PKCE, no client secret, no API key), verifies the ID token against OpenAI's published keys, checks the `chatgpt.tokens.use.direct` permission and stores the tokens encrypted (DPAPI on Windows) in `secrets/`. It never reads browser cookies or your ChatGPT chats. The PC gets one persistent host identity, `urn:uuid:<uuid>`, kept in `secrets/chatgpt-host.json` and sent as `ext_agent_host_id`; the first sign-in registers the app (`dynamic_agent_client` + `agent_name_hint`) and the issued `client_id` is saved before the code exchange and reused afterwards. Then pick a model from the list it prints: `npm run chatgpt:signin -- --set-model <slug>`.

- Requests count toward your ChatGPT plan's usage. When OpenAI reports the plan or app limit is reached (`subscription_sharing_usage_limit_exceeded`), the bridge stops calling ChatGPT and pauses ChatGPT stages; nothing switches to a paid option. Restart the bridge after checking ChatGPT Settings > Usage.
- If the account is not eligible (`subscription_sharing_user_not_eligible`), ChatGPT stays disconnected and says why.
- If web search is not offered through plan sharing, ChatGPT still answers, but marks the reply as having no live research, and it cannot pass the source gates.
- To use prepaid API credit instead, set `APS_OPENAI_AUTH=api-key` with `OPENAI_API_KEY`.
- Disconnect any time in ChatGPT Settings > Security and login.

Claude uses the Anthropic API key. If the Console organisation runs out of credit, the bridge stops calling Claude instead of retrying.

## Live web research (ChatGPT)

ChatGPT calls go through OpenAI's Responses API with the hosted `web_search` tool (location set to Tamil Nadu, India), so government fact checks rest on pages it actually retrieved in that reply. Each ChatGPT reply ends with "Web search: N searches run. Sources retrieved in this reply:" and the URLs. At stages 2 and 3 every cited source must be one of those retrieved pages; a source from memory is refused, and a real ChatGPT reply with no web search cannot pass a source gate. Web search calls are billed by OpenAI as a tool call on top of tokens. `APS_OPENAI_WEB_SEARCH=0` turns it off (and with it the ability to pass the source gates).

## Project knowledge

Put `.md` or `.txt` files in `knowledge/` (git-ignored): project instructions, reel rules, the list of published topics. They are sent with every request to both assistants, capped at `APS_KNOWLEDGE_CHARS` (default 12,000 characters, about 3-4k tokens per call).

## Real verification

`npm run verify:real` runs live checks against both APIs in a separate throw-away database (`data-verify/`): ChatGPT to Claude and Claude to ChatGPT hand-offs, a live web search that retrieves a government page (and opens it from this computer), the approval gates with the real assistants, a text attachment, and the daily token cap. It costs real tokens (roughly 30-60k) plus a few web-search calls.

On Windows, `setup-keys.ps1` stores the keys encrypted with Windows DPAPI and `start-bridge.ps1` (`-Check` for the live check) runs the app with them, so no plain-text `.env` is needed.

## How it works

- **Send to Both, ChatGPT only, or Claude only.** Each assistant gets its role prompt, the production status of every reel, the last 12 messages (long messages trimmed) and the text of any attached text files. It does not resend the whole history, to keep cost down.
- **Hand-offs.** When a reply contains `@Claude` or `@ChatGPT`, it is passed to that assistant. A chain started by one message from Balaji stops after 3 AI replies (`APS_MAX_HOPS`), and you get a note saying so.
- **Loop and duplicate protection.** Each message has a unique id, so a resend (double click, network retry, restart) is stored once. A reply that repeats one of that assistant's recent replies is suppressed. `NO_REPLY` stores nothing.
- **Cost limit.** Calls stop for the day once `APS_DAILY_TOKEN_BUDGET` tokens (default 300,000, both providers together) are used. The Usage panel shows tokens per provider and model.
- **Persistence.** Everything (messages, approvals, attachments, analytics, outbox) is in `data/aps.db` and `data/attachments/`. A message that was mid-delivery when the app stopped is delivered once after a restart.
- **Status.** The header shows each assistant as ready, replying, connected, error or not connected, with the last error on hover.

## The approval gates

| Stage | Owner | What the app requires |
|---|---|---|
| 1 Research and topic discovery | Claude | submit |
| 2 Factual verification and topic approval | ChatGPT | at least one source URL; warning if none is a government or primary domain |
| 3 Content brief, sources, hook, retention | ChatGPT | the brief text and source URLs |
| 4 Script and storyboard | Claude | submit |
| 5 Script approval | ChatGPT | approve or request changes |
| 6 Video production | Claude | refused unless stages 3 and 5 were approved |
| 7 Final video and thumbnail audit | ChatGPT | quality score 0-100; approve skips stage 8 |
| 8 Corrections | Claude | submit sends it back to stage 7 for re-audit |
| 9 Editorial clearance | ChatGPT | score of 90 or more |
| 10 Publishing authorisation | Balaji only | buttons in the Production panel |

Assistants record stage actions with an `aps-action` block in their reply (the format is in their prompts). The app checks who wrote the reply, so Claude cannot approve its own work and neither assistant can act on Balaji's stage. Nothing can skip a stage. Every attempt, accepted or refused, is in the item's Approval record. More than 3 correction cycles pauses the item for Balaji. If ChatGPT cannot be reached while a reel waits on it, the reel is paused, not bypassed, and resumes when ChatGPT answers again. Stage 10 only records your authorisation: **this app never publishes anything.**

Claude's `aps-task` blocks for Scout and James are logged in the Scout / James panel. No Scout or James program is connected to this app; they are records for follow-up.

## Analytics

The "Record real analytics" form stores numbers you read from Instagram Insights or YouTube Studio at 24 hours, 72 hours and 7 days. A source is required, unknown fields stay empty, and nothing is estimated. Recorded numbers appear in the shared conversation, so ChatGPT sees them in its next brief. The app does not pull analytics from Instagram or YouTube automatically: that needs Meta Graph API and YouTube Analytics API app setup, which is not done.

## Security

- Binds to 127.0.0.1 (this computer only). To open it to your phone on the same network, set `APS_HOST=0.0.0.0` **and** `APS_ACCESS_TOKEN`, then open `http://<computer-ip>:8787/?token=<your token>`.
- Keys live only in `.env` or your environment. No passwords are stored anywhere.

## Settings (`.env`)

| Variable | Default | Meaning |
|---|---|---|
| `APS_OPENAI_AUTH` | `chatgpt-plan` | `api-key` to use prepaid OpenAI API credit instead of the ChatGPT plan |
| `APS_CHATGPT_PLAN_MODEL` | model chosen at sign-in | ChatGPT model on the plan |
| `OPENAI_API_KEY`, `APS_OPENAI_MODEL` | none | ChatGPT via OpenAI API (only with `APS_OPENAI_AUTH=api-key`) |
| `ANTHROPIC_API_KEY` | none | Claude via Anthropic API |
| `APS_CLAUDE_MODEL` | `claude-opus-5-5` | Claude model |
| `APS_CLAUDE_EFFORT` | `medium` | `low` / `medium` / `high`: lower is cheaper |
| `APS_CLAUDE_FALLBACKS` | on | set `0` to turn off Anthropic's server-side refusal fallback |
| `APS_MAX_HOPS` | 3 | AI replies per chain |
| `APS_DAILY_TOKEN_BUDGET` | 300000 | daily token cap, both providers |
| `APS_CONTEXT_MESSAGES` | 12 | recent messages sent with each request |
| `APS_MAX_CORRECTION_CYCLES` | 3 | before pausing for Balaji |
| `APS_PORT`, `APS_HOST`, `APS_ACCESS_TOKEN` | 8787, 127.0.0.1, none | server |
| `APS_DATA_DIR` | `./data` | where the database and attachments live |
| `APS_OPENAI_WEB_SEARCH` | on | `0` turns off ChatGPT's live web search |
| `APS_KNOWLEDGE_DIR`, `APS_KNOWLEDGE_CHARS` | `./knowledge`, 12000 | project knowledge sent with every request |

## Tests

```bash
npm test
```

36 tests, using scripted stand-ins and a fake fetch (no API calls): the Murugan Anna midday solar shutdown reel taken through all 10 stages, hop limit, duplicate ids, repeated replies, ChatGPT outage pausing a gate, missing keys, token budget, stage rules, correction-cycle limit, analytics rules, restart persistence through the real server, crash recovery, the access token, Responses/web-search parsing, retrieved-source gate checks, project knowledge, and the ChatGPT plan adapter (streaming, usage-limit stop, eligibility, unsupported web search, token refresh) and the sign-in protocol (authorization URL, host identity, callback, token response, ID token).
