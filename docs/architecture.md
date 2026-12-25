# Architecture

`Orchestrator` invokes one worker through `runAgent`, runs an injected security scan, and asks a separate agent invocation for a strict JSON review. Failed or unknown reviews feed their details into a new worker prompt for up to three cycles.

Providers use only Node built-ins. Codex and Gemini wrap local CLI processes; the local provider sends task prompts to the configured OpenAI-compatible HTTP(S) endpoint and rejects write requests. Configuration is JSON plus environment overrides. The orchestrator runs built-in sandbox, secret, and prompt-injection security scans before review. Persistence, dashboard, MCP server, routing, and graphing are not implemented in Stage 1.
