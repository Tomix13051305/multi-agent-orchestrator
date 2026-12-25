# multi-agent-orchestrator

A command-line orchestrator that gives tasks to Codex, GPT, Gemini or a local model, checks every answer for known secret formats, and by default asks for an independent review. An answer counts as approved only with verdict `pass`.

![Node.js 22.13+](https://img.shields.io/badge/node-%3E%3D22.13-3c873a) ![License: MIT](https://img.shields.io/badge/license-MIT-blue) ![Required dependencies: 0](https://img.shields.io/badge/required%20dependencies-0-lightgrey)

## Why

One AI agent that writes code and also decides whether the code is good is a weak setup. It also stops working when its usage limit is reached, and it reads files that may contain instructions from strangers. This project separates the roles: a planner (you, or Claude over MCP) describes the task, one agent does it, another run reviews it, and the program around them keeps the limits, the history and the security checks.

```mermaid
flowchart LR
  Boss["Claude or you"] -->|CLI or MCP| Orch[Orchestrator]
  Orch --> Inputs["Input checks<br/>secrets, prompt injection"]
  Inputs --> Router["Router<br/>pass rate, limits"]
  Router --> Box["Sandbox<br/>copy of the project"]
  Box --> Agents["codex / gpt / gemini / local"]
  Agents --> Scan["Output check<br/>secrets in text and files"]
  Scan --> Review["Independent review<br/>pass / fail / unknown"]
  Review -->|remarks, up to 3 cycles| Router
  Review -->|pass| Result
  Orch <--> DB[("SQLite")]
  Orch --> Log["Audit log<br/>hash-chained JSONL"]
```

## Quick start

You need Node.js 22.13 or newer and Git. The demo uses scripted agents, so it works without any account:

```bash
git clone https://github.com/Tomix13051305/multi-agent-orchestrator.git
cd multi-agent-orchestrator
npm install --omit=optional
npm run demo
node src/cli.js dashboard --demo
```

The demo shows the review loop, a blocked secret, a blocked prompt injection, the fallback to the local model, and a plan with dependencies. The last command starts a dashboard with sample data. Open `http://127.0.0.1:4317/` in a browser, and press Ctrl+C to stop it.

## Use real agents

| Agent | What you need |
|---|---|
| `codex`, `gpt` | [Codex CLI](https://github.com/openai/codex) with a ChatGPT login. `npm install` without `--omit=optional` installs it; then run `npx codex login` |
| `gemini` | Antigravity CLI (`agy`) with a login |
| `local` | Any OpenAI-compatible server, for example LM Studio on `http://localhost:1234/v1` |

One of them is enough to start. The local model can only answer with text, so write tasks need one of the others. Copy `config.example.json` to `config.json` to choose models and settings, then:

```bash
node src/cli.js doctor
node src/cli.js run --type code --prompt "Write a JavaScript function that validates an IBAN, with tests"
node src/cli.js run --type code --write --cwd ../my-project --prompt "Add input validation to signup.js"
node src/cli.js apply <taskId>
```

A write task changes a copy of the project. `apply` lists the changed files, and `apply <taskId> --yes` writes them to the project. Both work only if the review passed. Look at the files in `.mao/workspaces/<taskId>/project` before you apply them.

The program reads `config.json` and stores its data in `.mao`, both in the folder where you start it. Run `apply`, `status` and `plan resume` from the same folder as the task. To use one configuration everywhere, set the environment variable `MAO_CONFIG` and an absolute `dataDir`.

The default reviewer is `gpt`, so the answer of a local model is sent to a cloud service for review. To keep a text task on your computer, use a local server with `--agent local --no-fallback --no-review`. The result is then not reviewed.

## Commands

After `npm link` you can type `mao` instead of `node src/cli.js`.

| Command | Purpose |
|---|---|
| `mao run` | Run one task; `--input <file>` passes a file as untrusted data |
| `mao apply <id>` | Preview or write the approved changes of a task or plan |
| `mao plan run <plan.json>` | Run steps with dependencies, in parallel where possible ([example](examples/plan.json)). `--cwd <dir>` selects the project; the default is the current folder |
| `mao plan resume <planId>` | Continue a plan after a limit or a crash |
| `mao route --type <type>` | Show which agent would be chosen, and why |
| `mao history`, `mao status <taskId>`, `mao stats` | Look at stored tasks and pass rates |
| `mao audit verify` | Check the hash chain of the audit log |
| `mao dashboard` | Local read-only web page with tasks, verdicts, limits and audit events |
| `mao mcp` | MCP server with `run_task`, `get_status` and `get_history` ([setup](docs/mcp.md)) |
| `mao doctor` | Show what is installed and reachable |

Run `mao help` for all options.

## Benchmark

24 tasks with answers that a program can check: code with hidden tests, exact answers, strict formatting. "First answer" is the result before any review.

<!-- benchmark:start -->
| Agent | Model | First answer | After review loop | Fixed | Broken | Not measured |
|---|---|---|---|---|---|---|
| codex | gpt-5.6-terra | 21/24 = 88% (69-96%) | 24/24 = 100% (86-100%) | 3 | 0 | 0 |
<!-- benchmark:end -->

Method, reviewer mistakes and limitations: [docs/benchmark.md](docs/benchmark.md).

## Security design

| Threat | Control | What it does not cover |
|---|---|---|
| An agent repeats or writes a credential | Answers, error messages, reviews and changed files are scanned with 16 rules. A finding in the answer or in a changed file blocks the task before the reviewer sees it. The database and the log keep only the rule name and position | Unknown formats, encoded secrets, compressed content and files over 2 MB; `mao run` lists files that were not fully scanned. The prompt itself is not checked. Blocked files stay in the project copy on your disk |
| Instructions hidden in files or web pages | Files given with `--input` are scanned in English and Russian, including hidden HTML, invisible Unicode and Base64, then wrapped as data in a random boundary. A high score stops the task | Heuristics can be bypassed. Project files and web pages that an agent opens by itself are not scanned |
| An agent damages the project | It works in a copy without `.git` and credential files. Only `mao apply --yes` writes changes back, only after verdict `pass`, and not over newer edits or through links | In `restricted` mode the agent runs as your user and is limited only by the sandbox of its own CLI. Docker mode is stricter, but was tested only as a generated command |
| Secrets in environment variables | Agent CLIs get an allowlisted environment | Proxy variables are passed on. The agent CLIs still read their own login files |
| A wrong answer looks approved | The review is a separate run with strict JSON output. Everything unclear counts as `unknown` | Reviewers make mistakes; see the benchmark |
| Someone edits the history | Hash-chained audit log | A cut-off end, or a deleted or completely rewritten file, is only visible if you keep the last hash elsewhere |
| Web pages read the dashboard | It listens on 127.0.0.1, checks the Host header, is read-only and uses a strict Content Security Policy | Other programs of the same computer can read it |

More detail: [docs/architecture.md](docs/architecture.md) and [SECURITY.md](SECURITY.md).

## Limitations

- The program depends on the behaviour of external CLIs. A new version of a CLI can change its options or messages.
- `codex` and `gpt` share one account limit, and often one model. A review by an agent of another provider is more independent.
- Statistics choose the worker, not the reviewer. The reviewer is GPT unless you change `reviewer` in the configuration.
- Routing by statistics needs reviewed tasks first. Until then the configured order is used.
- Not tested with real services in version 1.0.0: Docker execution, and Gemini unless the benchmark table lists it.
- `node:sqlite` prints an `ExperimentalWarning` on Node.js 22. It is harmless.
- Copies of write tasks stay in `.mao/workspaces` until you delete them.

## Development

```bash
npm run check
npm run benchmark -- --agents codex,local
npm run benchmark:report
```

`npm run check` tests the syntax of all files and runs the test suite, which needs no network and no accounts. The benchmark uses real agents and your usage limit. It also runs code written by the models on your computer, with network access and without a strong sandbox.

## License

[MIT](LICENSE)
