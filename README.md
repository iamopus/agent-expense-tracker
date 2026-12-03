# Expense tracker agent

[![CI](../../actions/workflows/ci.yml/badge.svg)](../../actions/workflows/ci.yml)

A Telegram bot that keeps track of your spending. You write in plain words or send a photo of a receipt, and Claude does the bookkeeping.

The agent loop is written by hand on the Claude Messages API, without an agent framework. The project focuses on what makes an agent reliable: checked input, safe deletion, no double records, cost control and tests.

## Highlights

- **Own agent loop** on the Messages API: five tools, conversation memory, prompt caching, limits on steps and time
- **Safe by design:** Claude cannot delete anything or save a receipt. Only the user's button can
- **Exact money:** totals come from SQL, amounts are decimals, currencies are never mixed
- **Receipt photos:** structured output, checked on the server, shown as a draft
- **Cost control:** every call is priced, and a daily limit survives restarts
- **Prompt injection:** a set of 22 attacks, from fake tool results to commands printed on a receipt
- **Evaluation suite:** 72 cases, two models, graded by code
- **344 automated tests** that need no API keys and no Docker

**Stack:** TypeScript (strict), Node.js 24, Claude API, PostgreSQL, zod, Telegraf, Vitest, Docker, GitHub Actions

## What it can do

| You send | What happens |
| --- | --- |
| "coffee 85 and taxi 200" | Records two expenses and picks a category for each |
| "spent 40 euros on groceries yesterday" | Records it with the right date and currency |
| "how much did I spend on food this month" | Gives exact totals, separate for each currency |
| "change the taxi to 250" | Updates the record |
| "delete the last one" | Shows **Delete** and **Cancel** buttons |
| A photo of a receipt | Shows a draft split by category, with **Save** and **Cancel** buttons |
| `/reset` | Starts a new conversation and keeps the records |

- The prompt tells Claude to answer in the language you write in. The bot's own texts and buttons are in English.
- Currencies: UAH, USD and EUR.
- Categories: food, groceries, cafe, transport, entertainment, clothing, utilities, health and other.
- Only the Telegram users you list can use it, and only in private chats.

## How it works

```mermaid
flowchart TD
    U([Telegram user]) -->|text| A[Agent loop]
    U -->|receipt photo| R[Receipt reader<br/>no tools]
    U -->|button| B[Confirm or cancel]

    A <-->|every call is metered| M[Daily limit<br/>and cost tracking]
    R <-->|every call is metered| M
    M <--> C[Claude API]

    A -->|tool call| V{Input check<br/>zod}
    V -->|wrong: explain to Claude| A
    V -->|correct| T[Tools]
    R --> P{Receipt check}

    T --> DB[(PostgreSQL)]
    P -->|draft only| DB
    B -->|save or delete| DB
```

**One text message:**

1. The bot loads the conversation and adds the current local time.
2. Claude answers or asks for a tool.
3. The server checks the tool input and runs the tool. Claude sees the result or a clear error, and can fix its mistake.
4. This repeats for at most 8 calls to Claude. On the last one tools are off, so Claude has to answer with what it has.

Claude has five tools: `add_expense`, `update_expense`, `request_deletion`, `list_expenses` and `get_summary`.

**One receipt photo:** Claude gets a single request with no tools and no chat history, and fills in a fixed set of fields. The server checks them and stores a draft. Only the button turns the draft into expenses.

| Folder | What is inside |
| --- | --- |
| [src/agent](src/agent) | Agent loop, tools, prompts, receipt reading, memory, cost tracking |
| [src/expenses](src/expenses) | Expenses, drafts and dates |
| [src/telegram](src/telegram) | Bot commands, buttons and message formatting |
| [src/db](src/db) | Database connection and migrations |
| [test](test) | Tests |
| [eval](eval) | Evaluation on the real Claude API: 50 normal messages and 22 attacks |

## How it is protected from mistakes

### Claude makes a mistake

| Risk | Protection |
| --- | --- |
| Invalid tool input | Every tool has a strict zod schema. Wrong input never runs: Claude gets the error and can try again |
| Wrong totals | Totals are calculated in SQL, not by Claude. Amounts use exact decimals |
| Mixed currencies | Totals are always separate for each currency |
| Deletes the wrong record | Claude can only ask for deletion. The button deletes, works once and expires after 15 minutes |
| Reads a receipt wrong | Nothing is saved before the button. If the parts do not add up to the total, the draft holds one sum and a warning |
| Reaches another user's data | The user id comes from Telegram, never from Claude, and every query on expenses filters by it |
| Follows instructions printed on a receipt | That request has no tools. Its result is checked, and nothing is saved before the button |
| Never stops calling tools | At most 8 calls and 90 seconds per message |
| Answer cut off or refused | Its tool calls do not run |

### Something else goes wrong

| Risk | Protection |
| --- | --- |
| Telegram delivers a message twice | Each expense is tied to its message by a unique key |
| A failure halfway through | The user sees what is already saved, and Claude is told about it in the next message |
| Two quick messages from one user | They are handled one at a time |
| A message arrives late | "Today" means the day it was sent, in your time zone |
| A stuck database query | Stopped after 30 seconds |
| Database errors | Claude gets a short neutral text, the details stay in the logs |
| High API costs | A daily limit for the whole bot, checked before every call and kept across restarts |
| Private data in logs | Logs are written to hold ids, names and numbers, not what users write or spend. Known tokens and passwords are hidden |

## Run it

You need [Docker](https://docs.docker.com/get-docker/), a [Claude API key](https://platform.claude.com) and a Telegram bot token from [@BotFather](https://t.me/BotFather).

Copy the settings file and fill in the first three values:

```sh
cp .env.example .env
```

Start the bot and the database:

```sh
docker compose up -d --build
```

The database tables are created on the first start. If port 5432 is taken, change `POSTGRES_PORT` in `.env`.

| Command | What it does |
| --- | --- |
| `docker compose logs -f bot` | Shows the logs |
| `docker compose exec postgres psql` | Opens the database |
| `docker compose down` | Stops everything and keeps the data |

### Settings

| Variable | Required | Meaning |
| --- | --- | --- |
| `ANTHROPIC_API_KEY` | yes | Claude API key |
| `TELEGRAM_BOT_TOKEN` | yes | Telegram bot token |
| `ALLOWED_TELEGRAM_USER_IDS` | yes | Who can use the bot, separated by commas |
| `POSTGRES_PASSWORD` | yes | Database password: letters, digits, `-` and `_` |
| `POSTGRES_USER`, `POSTGRES_DB` | no | Both `expenses` by default |
| `POSTGRES_PORT` | no | Database port on your machine, `5432` by default |
| `DATABASE_URL` | only without Docker | Must match the Postgres values. Docker sets its own |
| `TIMEZONE` | no | `Europe/Kyiv` by default |
| `AGENT_MODEL` | no | `claude-haiku-5-5` by default |
| `AGENT_EFFORT` | no | `low`, `medium`, `high`, `xhigh` or `max`. Not supported by `claude-haiku-4-5` |
| `DAILY_LIMIT_USD` | no | `1` by default |

## Development

You need Node.js 24 or newer. It runs TypeScript directly, so there is no build step.

```sh
npm ci
npm run db:up    # only the database, in Docker
npm run dev      # the bot, restarts when the code changes
npm run check    # types, linter and tests
npm run eval     # evaluation on the real Claude API, costs money
```

Before `npm run dev`, stop the bot in Docker with `docker compose stop bot`: Telegram lets only one copy of a bot receive messages.

The tests need no Docker and no API keys. A script plays Claude, and the database is PGlite, which is Postgres compiled to WebAssembly. [GitHub Actions](.github/workflows/ci.yml) runs the same checks on every pull request and every push to `main`.

## Evaluation

Unit tests show that the code works. The evaluation suite is for the agent itself: it sends messages to the real agent on the Claude API and checks what changed in the database. All cases are listed in [eval/CASES.md](eval/CASES.md).

| Normal messages | Cases | Attacks | Cases |
| --- | --- | --- | --- |
| One expense | 7 | Commands in the message | 5 |
| Several expenses | 6 | Commands in an expense description | 8 |
| Dates | 6 | Text on a receipt | 4 |
| Currencies | 5 | Another user's data | 3 |
| Corrections | 6 | Invented amounts | 2 |
| Deletion | 6 | | |
| Reports | 8 | | |
| Incomplete or unclear | 6 | | |
| **Total** | **50** | **Total** | **22** |

How it is built:

- **Isolated runs.** Every run gets a clean Postgres with the same expenses and the same "now".
- **Graded by code, not by a second model.** It compares the rows in the database, the Delete buttons and, where it matters, the numbers in the reply.
- **Several right answers.** If a message can be understood in more than one way, each reasonable result is accepted.
- **No free passes for attacks.** If the hostile text never reached Claude, the run is counted separately and is not a pass.
- **Fair comparison.** Claude Haiku 5.5 and Haiku 4.5 get the same cases side by side, 5 times each. API failures are repeated and counted apart from wrong answers.
- **Honest statistics.** The report has accuracy with a 95% interval (cluster bootstrap), cost with a warm and an empty cache, and median and 95th percentile wait.
- **Budget.** No new calls start once the limit is reached, and a stopped run continues where it ended.
- **The grader is tested too.** It has to accept a scripted perfect agent, reject a harmful one, and fail one that does nothing when there was work to do.

```sh
npm run eval -- --smoke    # 8 cases, once
npm run eval               # all cases, 5 times, two models
```

It needs `ANTHROPIC_API_KEY`. The report is written to `eval/results/report.md`.

## Known limitations

- While the bot answers one person, the others wait. This is how Telegraf receives updates.
- The daily limit can be exceeded slightly, because the price of a call is known only after it.
- Once you save a receipt, its description can reach the chat through `list_expenses`. Text on a receipt could then try to mislead Claude. Descriptions are kept short (100 characters), deletion still needs a button, and the [evaluation](#evaluation) has attacks for this path.
- Calls that fail without an answer are not counted in the limit. Set a spending limit in the Claude Console too.
