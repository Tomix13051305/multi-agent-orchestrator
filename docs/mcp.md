# MCP server

`mao mcp` lets Claude, or another MCP client, use the orchestrator directly. It speaks MCP over stdio (protocol versions 2025-06-18, 2025-03-26 and 2024-11-05).

## Tools

| Tool | Purpose |
|---|---|
| `run_task` | Start a task. Returns the result, or `state: "running"` and a `taskId` if it takes longer than `wait_seconds` (default 50) |
| `get_status` | State, verdict, answer and attempts of one task |
| `get_history` | Recent tasks |

## Registration

Claude Code, started in the project that the agents may see:

```bash
claude mcp add orchestrator -- node /path/to/multi-agent-orchestrator/src/cli.js mcp
```

Clients with a JSON configuration:

```json
{
  "mcpServers": {
    "orchestrator": {
      "command": "node",
      "args": ["/path/to/multi-agent-orchestrator/src/cli.js", "mcp"],
      "env": { "MAO_CONFIG": "/path/to/config.json" }
    }
  }
}
```

If the client starts the server in another folder, set `mcp.allowedRoots` and an absolute `dataDir` in the configuration.

## Safety defaults

- `cwd` and inputs must be inside `mcp.allowedRoots`. The default is the folder in which the server was started.
- Write tasks are off until `mcp.allowWrite` is `true`. They edit a copy; only a person can apply it with `mao apply`.
- The review cannot be switched off unless `mcp.allowUnreviewed` is `true`.
- At most `mcp.maxQueued` tasks (default 10) run or wait at the same time.
- A message may be at most 5 MB and a batch at most 100 messages. Batches exist only in the versions before 2025-06-18.
- When the client closes the connection, running tasks are cancelled and recorded.

The server is tested by protocol tests that start it as a separate process with scripted agents (`tests/mcp.test.js`). It has not been tested with every MCP client.
