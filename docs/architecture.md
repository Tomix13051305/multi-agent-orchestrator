# Architecture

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

## One task

1. Inputs are read by the orchestrator, checked, and wrapped as untrusted data (`src/security/inputs.js`).
2. The router orders the agents (`src/router.js`). The first available one runs the task (`src/agent.js`, `src/providers/`).
3. The answer, and every changed file that could be applied, is checked for credentials (`src/security/secrets.js`). File names are checked too. Files over 2 MB are skipped, binary files are searched only for plain text; both are listed in the result. Folders such as `node_modules` and `.git` are ignored and never copied back. A finding ends the task with status `blocked`. Credentials in error messages are replaced with a marker. A review that contains a credential is dropped, and the verdict is `unknown`.
4. Unless the review is switched off, a separate agent run reviews the result and must answer with strict JSON. Anything else counts as `unknown`.
5. On `fail` or `unknown` the worker gets its previous answer and the remarks, up to three cycles in total. If no reviewer could run, the task ends at once with verdict `unknown`.

Statuses: `ok`, `limit`, `auth`, `network`, `denied`, `timeout`, `error`, `blocked`. Verdicts: `pass`, `fail`, `unknown`, or `null` when no review was requested. A result without `pass` is never presented as approved.

## Routing

Each task type has a configured order of agents. Once an agent has `routing.minSamples` reviewed answers for a type, its smoothed pass rate `(pass + 1) / (all + 2)` is used instead, compared with 50% for agents without enough data. Unknown verdicts count as answers without a pass. The local model is always last in this order and never gets write tasks.

`codex` and `gpt` share one provider and one limit. After `limit` or `auth` the whole provider is skipped for a configured cooldown, or after `limit` until the time in the message of the provider (read as local time if it names no zone). Network errors and timeouts are retried on the same agent with growing delays, other errors once, then the next agent is used. `denied` and `blocked` are final. The result shows which agent did the work and why.

The reviewer is `config.reviewer` (default `gpt`), also when the same agent did the work: the review is then a new run without the earlier conversation. If the reviewer is not available, the next agent is used. With `null`, an agent from another provider than the worker's is preferred. A review by the local model is marked `reviewerTier: "fallback"`. Reviewers are not ranked by statistics, because the stored pass rates measure workers.

Every provider runs one call at a time, reviews included. `src/locks.js` combines a queue inside the process with lock files in `<dataDir>/locks`, so separate `mao` processes that use the same data folder also wait for each other.

## Project copies and the sandbox

Agents never work in the project itself. A task with a project folder runs in a copy under `<dataDir>/workspaces/<id>`. Links, `.git`, `node_modules` and credential files such as `.env` or `*.key` are not copied. `mao apply <id>` shows the changes; with `--yes` it writes them back, but only for verdict `pass`, only if the files are still exactly the ones that were reviewed, only if the project files have not changed since the copy, and never through links. All files are checked before the first one is written. Deletions need `--allow-delete`.

The copy of a read-only task is deleted when the task ends. The copy of a write task or a writing plan stays until you delete it. Projects over 500 MB are refused. A task without a project folder starts in an empty folder.

- `restricted` mode: the separate copy, an allowlisted environment, and the CLI's own sandbox flags. This is not a kernel isolation boundary: the agent process runs as your user, and nothing in this mode stops it from reading other files of that user by absolute path.
- `docker` mode: used when `sandbox.docker.image` is set and Docker runs. The image must contain the agent CLI. The container has no capabilities, a read-only root, resource limits, a non-root user, and only the working folder mounted. Cloud agents need `docker.network: true` and a login, which `docker.authDir` mounts read-only at `/auth` for the image to use. The generated command is covered by unit tests; it has not been run against a real Docker installation.

## Plans

`src/graph.js` runs a plan: a list of steps with dependencies. Steps start when their dependencies have passed, so independent steps on different providers overlap, up to four at a time. A step passes with verdict `pass`, or with status `ok` if it has `"review": false`. A plan with an unreviewed writing step cannot be applied. Answers of earlier steps are passed on as untrusted data. If a step does not pass, the steps that need it are skipped and other branches continue. Steps that write share one workspace; a writing step never overlaps another step of the plan. States are stored, and `mao plan resume <id>` repeats only the steps that did not pass. The files of a writing step that did not pass, or was cut off, are rolled back, so later agents and reviewers never see them.

## Storage

`src/store.js` keeps tasks, attempts, provider limits and plans in `<dataDir>/mao.sqlite` (WAL mode). Known credential formats are redacted before texts are written. A prompt is kept as a summary of up to 500 characters; final answers and plans are kept in full. Tasks of a process that no longer exists are marked `interrupted` when the database is opened.

`src/audit.js` appends one JSON line per event to `<dataDir>/audit.jsonl`. Prompts and answers appear only as length and SHA-256. Each line contains the hash of the previous one, so `mao audit verify` finds lines that were edited, reordered or removed from the middle. It cannot see that lines were cut off at the end or that the file was deleted, unless you keep the last hash somewhere else, and someone who can rewrite the whole file can also recompute the chain.

## Dashboard and MCP

`src/dashboard/` serves one static page and one JSON endpoint on 127.0.0.1. It opens the database read-only: a task whose process has died is displayed as interrupted, but only the next `mao` command records that. Prompts appear as the redacted summary; answers are not sent to the page. `src/mcp-server.js` is described in [mcp.md](mcp.md).
