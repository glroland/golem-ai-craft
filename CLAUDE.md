# Golem AI Craft

LLM-driven Minecraft agent (mineflayer) that follows an immutable mission and takes requests in
game chat. TypeScript on Node, run through `tsx`. See README.md for usage and layout.

## Conventions

- Local commands are `make` targets. Add new ones to the Makefile, and check with `make check`.
- The LLM is any OpenAI-compatible endpoint. A key is sent only if `llm.apiKeyEnv` names one.
- The mission file is validated strictly (`src/config.ts`) and frozen. The Helm values files
  use the same shape, so a schema change must be reflected in both and in `missions/example.yaml`.
- One image for all agents; missions are deployment config.
- Deploy conventions follow the `luminary` project (`deploy/`, Jenkinsfile, k3s scripts).

## Gotchas

- mineflayer-pathfinder: parkour is off (the bot gets stuck), and `goto()` resolves even when no
  path exists, so arrival is checked afterwards. Digging and placing while walking are off.
- The server is offline-mode Paper behind a newer version than mineflayer; the bot connects as 26.1.

## Status

Step 1 (mission agent with in-game chat) works. Step 2 is a shared context environment accessed
through MCP tools: push its events into `src/inbox.ts` as a new source and add tools beside
`src/actions.ts`. Open question: may that context only inform the agent, or also instruct it?
