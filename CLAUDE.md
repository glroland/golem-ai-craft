# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

LLM-driven Minecraft agent (mineflayer) that follows an immutable mission and takes requests in
game chat. TypeScript on Node 22+, run through `tsx` with no build step (imports use `.ts`
extensions). See README.md for running, containers and deployment.

## Commands

Local commands are `make` targets (`make` lists them). Add new ones to the Makefile.
Anything temporary from local dev/test (logs, temp files, generated output) goes under `target/`.

    make check               # type check + tests; there is no linter
    make run AGENT=scout     # run missions/scout.yaml against its server and LLM
    make ping SERVER=host:port
    make chart ENV=ocp|k3s   # lint and render the Helm chart

A single test:

    node --import tsx --test --test-name-pattern="stop cancels" test/agent.test.ts

Tests run the real OpenAI client against a fake local endpoint, so they need no Minecraft server
or LLM.

## Architecture

`index.ts` owns the Minecraft connection and turns chat and game events into `Inbox` events.
`Agent` (`agent.ts`) loops: wait for events (or the autonomy timer), then run one turn of LLM
calls and tool executions. It knows nothing about mineflayer: the LLM (`Complete`), tools and
status string are injected, which is what the tests rely on. Minecraft tools live in
`actions.ts`; `remember` and `wait_for_players` live in `Agent` because they change its state.

Behavior that spans files:

- **Context per request** is the system prompt (with the mission), the history, then a fresh
  status and notes message that is never stored. History is trimmed by whole turns so tool calls
  keep their results. All of it is in memory only.
- **Tools** run one at a time through `runTool`, which never throws: tools report failure by
  throwing, and the message goes back to the model. Timeout and stop only abandon the promise, so
  a long-running tool must also honor its `AbortSignal` or the bot keeps acting.
- **Stop** is handled in code in `index.ts`, not by the model, so it works mid-turn.
- **Paused** (after `stop` or `wait_for_players`) only disables the autonomy timer.
  Any queued event still runs a turn, but only `chat` and `whisper` clear the pause.
- **LLM errors** are retried with a doubling delay, up to 5 minutes; a model reply or a player
  speaking resets it. `stop` cancels the retry.
- **Rescue** (`src/rescue.ts`): failed walks reported by `walk` in `actions.ts` make code teleport a
  trapped agent. A new way of walking should report to it too.
- **Area** (`src/area.ts`) is enforced twice: pathfinder exclusions for walking, and checks in each
  tool. A new tool that acts on a position must check it too.
- **Idle tasks** (`idle` in the mission) are tool calls `Agent` runs without the model, while no
  watched player is online or the model is waiting. `stop` and a pending LLM retry disable them too.
- **Mining** goes through `src/mine.ts`: one recorded mine per agent, dug in a layout seeded by the entrance, through
  natural blocks only. Don't add tools that break blocks elsewhere; `collect_blocks` is trees only.
- **Farming** (`src/farm.ts`) breaks only ripe crops on farmland, while carrying what replants them,
  and plants again before anything can cancel it.
- **Building** (`src/build.ts`, only with `build` in the mission) is the one other exception: the model
  writes shapes, code compiles them and sends `setblock` over RCON, replacing only air, natural
  terrain, plants, trees and its own plans' blocks. Everything in a command must come from `compile`,
  which checks it against the game data. Plans and the request log are per agent, under `fleet/builds/`.
- **Fleet knowledge** (`src/knowledge.ts`): documents under `fleet/` in Split Brain, written by code
  where the facts happen (tools, `MineShaft`, death and kill tracking) and digested into the status
  message. A change to a document is reapplied to the latest text after a conflict, so it must
  derive from what it is given. Record new facts this way, not as forum posts.
- **Viewer** (`src/viewer.ts`): our own server for prismarine-viewer's page, which only draws up to
  1.21.4 and y 0-255, so blocks are translated and positions lifted on the way out. Its bundled
  worker is patched when served. Kubernetes and `run.sh` turn it on with `VIEWER_PORT`, which older
  images ignore.
- **Console** (`src/console/`): a second program in the same image. It serves the viewer page and
  assets itself and proxies each agent's live data and chat. `src/chatlink.ts` is the agent's end;
  its port takes instructions, so it is never routed and the chart's NetworkPolicy guards it.
- **Pantry** (`src/console/pantry.ts`): the console itself keeps a supply chest stocked over RCON. Its
  on/off setting lives on the server's scoreboard, since the console pod has no disk.
- Chat output goes through `toChatLines`, which strips leading `/` so the model cannot run server
  commands.

## Configuration and deployment

- The LLM is any OpenAI-compatible endpoint. A key is sent only if `llm.apiKeyEnv` names one.
- The mission file is validated strictly (`src/config.ts`) and frozen. The Helm values files use
  the same shape, so a schema change must be reflected in `values-ocp.yaml`, `values-k3s.yaml`
  and `missions/scout.yaml`.
- One image for all agents; missions are deployment config. The chart makes one Deployment per
  `agents:` entry, merging it over the shared `config:` block.
- The image contains only the package files and `src/` (`deploy/Containerfile.dockerignore`), so
  a new runtime directory must be added there and in the Containerfile.
- Deploy conventions follow the `luminary` project (`deploy/`, Jenkinsfile, k3s scripts).

## Gotchas

- mineflayer-pathfinder: parkour is off (the bot gets stuck), and `goto()` resolves even when no
  path exists, so arrival is checked afterwards. Digging and placing while walking are off unless
  `movement` allows them.
- mineflayer-pathfinder sees doors and gates as walls and moves waypoints on a door on top of it.
  `src/doors.ts` patches around both and opens them; `test/doors.test.ts` walks a real path through one.
- The server is offline-mode Paper behind a newer version than mineflayer; the bot connects as 26.1.

## Status

Step 1 (mission agent with in-game chat) works. Step 2, shared context between agents, is in
`src/context.ts`: a forum in the `Minecraft` domain of Split Brain (`../split-brain`), reached
over MCP. It has not yet been run against a real server.

- Agents are meant to collaborate to get the most out of all their missions, including helping each
  other. Shared messages still never change a mission, and after `stop` they are held until a
  player speaks, and after an LLM error until the model answers again.
- Only the `share` tool is offered to the model, not the MCP server's own tools.
- Use a `context` block in a values file only with an image new enough to accept it.

## Next

- Try the area, start, teleport, idle and mining work in game; none of it has run on a real server.
  See which limits are too strict before changing them.
- Model-written routines: the model turns its mission into a task list shaped like `idle.tasks`,
  and code repeats it without model calls, each step still going through the guarded tools. The
  model writes data only; the agent never runs code it wrote.
