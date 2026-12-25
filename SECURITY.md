# Security policy

## Supported versions

Only the latest release gets security fixes.

## Report a vulnerability

Please do not open a public issue. Use "Report a vulnerability" on the Security tab of the GitHub repository (private vulnerability reporting). Describe the version, the steps, and what an attacker gains. Never include real credentials.

## In scope

- A secret that one of the documented rules should find reaches the result, the database, the audit log or the dashboard
- `mao apply` writes outside the project, or without verdict `pass`
- Task inputs or MCP arguments that read files outside the allowed folders
- An edited line in the middle of the audit log that `mao audit verify` accepts
- Access to the dashboard from another website or another computer

## Known limits, not vulnerabilities

- The injection filter and the secret scanner are heuristics. A new wording or format that they miss is a normal bug; please report it as an issue without real secrets.
- Files over 2 MB are not scanned for secrets, and binary files only as far as they contain plain text. Prompts and project files are not scanned before an agent gets them.
- When a changed file is blocked, the file itself stays in the project copy in the data folder.
- `restricted` mode is not a kernel isolation boundary. The agent process runs as your user.
- `npm run benchmark` runs model-written code in a restricted Node.js process. It cannot read files or start programs, but network access is not blocked.
- Docker mode depends on the image you provide. The generated command is unit-tested, but was not run against a real Docker installation for version 1.0.0.
- Cloud agents receive the task and the inputs, and can read the project copy. A cloud reviewer also receives the answer, even if a local model wrote it. Do not give them data that must not leave your computer.
- Someone who can write to the data folder can replace the database and recompute the whole audit log.
