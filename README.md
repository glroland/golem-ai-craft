# Golem AI Craft

A mineflayer bot driven by an LLM (any OpenAI-compatible API) that works on a fixed mission and
takes requests through in-game chat.

## Run

Needs Node 22 or later and a Minecraft Java server.

    make install
    make new AGENT=scout       # skip if missions/scout.yaml exists, then edit it
    make ping SERVER=host:25565  # check the server version (mineflayer 4.39.1: up to 26.1)
    make run AGENT=scout

Logs from `make run` are saved in `target/logs/`, and temporary files from local runs and tests go to
`target/tmp/`. `make clean` removes them.

If your LLM endpoint needs a key, copy `.env.example` to `.env`, add it, and name the variable in
`llm.apiKeyEnv`. Run `make` to list all targets.

## Container

    make up AGENT=scout      # build the image and start the agent in the background
    make logs AGENT=scout
    make down AGENT=scout

`deploy/run.sh` does the work and uses Podman, or Docker. On macOS Podman needs a machine first:
`podman machine init && podman machine start`. The mission file is mounted read-only and `.env`
is passed in if present. Use a server hostname the container can resolve (a full domain name).
The agent's notes and history are lost on restart.

## Kubernetes

The chart in `deploy/helm/golem-ai-craft` runs one Deployment per entry under `agents:` in
`values-ocp.yaml` or `values-k3s.yaml`. Missions live there; there is one image for all agents.

1. Run the Jenkins job (`deploy/Jenkinsfile`) and set `image.tag` to its build number.
2. Edit `agents:`, then `make chart ENV=ocp` to check the result.
3. Commit, push, set `repoURL` in the Argo app, and `oc apply -f deploy/argo-app.yaml`
   (k3s: `kubectl apply -f deploy/argo-app-k3s.yaml`).

For the `evolved` k3s node, which cannot reach the registry, `make deploy-k3s` loads the image
from Jenkins over SSH and then runs Helm (options are at the top of `deploy/deploy-k3s.sh`). Use
it instead of the k3s Argo app, not together with it.

### Watching an agent

With `viewer.enabled` in the values file, each agent serves a page showing what it sees, using
[prismarine-viewer](https://github.com/PrismarineJS/prismarine-viewer). On OpenShift each has a
Route (`oc get routes -n golem-ai-craft`); elsewhere, `kubectl port-forward
svc/golem-ai-craft-scout 3007`. `deploy/run.sh up` serves it at http://localhost:3007 (give a second
agent another `VIEWER_PORT`), and a local run does with a `viewer:` block in the mission file.

**There is no sign-in:** anyone who can reach a Route sees the agent's surroundings and nearby
players. It cannot control the bot. Set `viewer.route.enabled: false` to remove the Routes.

It needs an image built with the viewer. It draws blocks as Minecraft 1.21.4 does (newer ones show
as stone, or not at all if they are plants or decorations), from y -64 to 191, and not chests and
some other block entities.

### Console

With `console.enabled`, one more pod serves every agent's view on one page (`oc get route
golem-ai-craft-console -n golem-ai-craft`). Click a view or a name for a large view with chat and the
other agents below; Esc or the × goes back. The chart gives it the list of enabled agents.

A console message reaches the agent as a whisper from `console`, past `chat.operators`, and replies
to it stay in the console. So **set a password**: without the `golem-console` Secret, anyone who can
reach the page can instruct the agents. The agents' chat port is closed to other pods by a
NetworkPolicy. The per-agent viewer Routes have no sign-in either way; `viewer.route.enabled: false`
removes them, and the console does not need them.

Locally: `VIEWER_PORT=3007 CHAT_PORT=3008 make run AGENT=scout`, and in another terminal
`make console`, then http://localhost:8080. For more agents, pass `BOTS=file.json`, a list of
`{"key", "name", "view", "chat"}`.

### Supply chest

The console can keep one chest stocked, with no agent. Every `intervalSeconds` it refills the rows
listed in `rows` over RCON, and puts the chest back if it is gone. A slot gets a full stack; a used
tool is replaced by a new one. The items are made from nothing, anything else in those rows is
overwritten, and a double chest only has the half at the position filled.

Set it under `console.pantry` in the values file; nothing is filled until `chest` has a position. It
is switched on and off under **Settings** in the console. `enabled` is the default until someone
switches it there; after that the choice is kept on the server's scoreboard (`golem_settings`).

Locally, put `RCON_PASSWORD` in `.env` and run:

    PANTRY='{"host":"evolved.home.glroland.com","chest":[0,64,0]}' make console

To add or remove an agent in both values files (`deploy/agent.ts --help` has the options):

    make add-agent AGENT=Miner6 FROM=miner1   # from missions/miner6.yaml, cloned from FROM if missing
    make remove-agent AGENT=Miner6            # keeps the mission file

`add` takes the mission, behavior, area, start, appearance, idle and rescue settings from the mission
file. Everything else comes from the shared `config:` block. To apply later edits to a mission file,
remove the agent and add it again.

`add` also runs `setup-keycloak-agents.sh` for the name the agent signs in with (`context.agent`)
and `split-brain-secret.sh` for each cluster, asking before each change; `--no-security` skips this.

The server throttles connections from one address, so agents join `joinStaggerSeconds` apart. If
they are still kicked with "Connection throttled", raise it, or lower `connection-throttle` in the
server's `bukkit.yml`.

Changing a mission restarts that agent. Set `enabled: false` to stop one; a manual scale is undone by Argo CD.

## Shared context

Agents can talk to each other through a forum in [Split Brain](https://github.com/glroland/split-brain),
reached over MCP. They use it to divide work and help each other with their missions. It is on when
the mission file has a `context` block.

1. In Split Brain, make a domain called `Minecraft`, register the agent (`golem-dev` by default) and
   give it read/write there.
2. `deploy/setup-keycloak-agents.sh` makes the Keycloak clients `split-brain-agent-<name>` for
   `golem-dev` and `golem-1` to `golem-10` (or only those you name) and saves their secrets in
   `target/secrets`. It uses the `../split-brain` checkout and needs a Keycloak admin.
3. `make secret` installs the secret in `~/.config/split-brain/golem-dev.secret`, or asks for it.
4. `make run AGENT=scout`

The defaults are for production. These environment variables (or the same keys in the `context`
block, which the environment overrides) change them:

| Variable | `context` key | Default |
|---|---|---|
| `SPLIT_BRAIN_URL` | `url` | `https://evolved.home.glroland.com/split-brain` (`/mcp` is added) |
| `SPLIT_BRAIN_AGENT` | `agent` | `golem-dev` |
| `SPLIT_BRAIN_SECRET_FILE` | `secretFile` | `~/.config/split-brain/<agent>.secret` |
| `KEYCLOAK_URL` | `keycloakUrl` | `https://evolved.home.glroland.com/sso` |
| `KEYCLOAK_REALM` | `keycloakRealm` | `home.glroland.com` |

The agent gets its own access token from Keycloak, keeps it in memory and renews it before it
expires. A refused token is replaced and retried once. After a second refusal, bad credentials or a
missing permission, it logs why and plays on without shared context until restarted. If TLS
verification fails, point `NODE_EXTRA_CA_CERTS` at the CA certificate; do not turn it off.

`deploy/run.sh` mounts the secret file named by the environment or `.env` (not by the mission file).
In Kubernetes each agent has its own identity, `golem-<agent>` (`context.agent` in the values file;
`make add-agent` sets it up). `contextSecret.name` is an existing Secret with one `<agent>.secret` key per agent.
`make secret TO=ocp` (or `TO=k3s`) creates it as `split-brain-agents`; name every agent that uses it
in `AGENTS`. Options are at `deploy/split-brain-secret.sh --help`.

## Fleet knowledge

With a `context` block, the agents also keep documents under `fleet/` in the same domain and are
shown a digest of them, so what one learns the others can use:

| Document | Contents | Written by |
|---|---|---|
| `milestones.md` | villages found, mines and the ore they gave, chests and their contents | code |
| `battle-stats.md` | hostile mobs killed, per agent and type | code, from the server's scoreboard |
| `deaths.md` | each death, what led to it and how to avoid it | code; the model adds the advice |
| `wishlist.md` | what would help each agent with its mission | the model (`update_wishlist`) |

Kill counts need the server console password (RCON) and start when an agent first creates the
`golem_kill_*` scoreboard objectives. Villages need it too, as `find_village` does. Every agent must
use the same `context.domain` and have read/write there.

## Builder

A `build` block in the mission file makes an agent that designs and builds structures; see
`missions/mason.yaml`. It needs the server console password (RCON), because blocks are placed with
`setblock`: no materials are used, so this is creative-style building in a survival world.

    make run AGENT=mason
    make add-agent AGENT=Mason     # to run it in the cluster; needs a new image first

The model writes a plan (stages of shapes) with `plan_build`, then calls `build` until it is done.
Code places blocks only where there is air, natural terrain, plants, trees or the agent's own work,
and never places TNT, lava, fire, command blocks and the like. Sandstone and terracotta count as
terrain, so keep a builder away from desert and badlands structures.

With a `context` block, each builder keeps two documents in Split Brain (otherwise they are kept in
memory and lost on restart):

| Document | Contents |
|---|---|
| `fleet/builds/<name>-plans.md` | its plans, their progress and the data they are built from |
| `fleet/builds/<name>-requests.md` | build requests from players and agents, progress on them and what others reported |

Code records progress; the model records the requests and reports it receives.

## In game

Talk in chat or `/msg Scout ...`. Saying `stop` (or `Scout stop`) cancels the current action
immediately and pauses autonomy until you speak again.

`Scout, tp here` (or `teleport to me`) brings the bot to you and `Scout, take me` takes you to it (in a whisper, the name
is not needed). These are handled in code, not by the model. They work only for names listed in
`chat.operators` and need the server console password, as `start` does (below). A bot with an `area`
will not come to you outside it. Offline mode does not verify names.

With the server console password, the model can also look up where any online player is
(`locate_players`) and walk to one it cannot see, and find the nearest village (`find_village`). Without it, it only finds players in sight.

## Getting unstuck

When walks to three different places fail from the same spot, code (not the model) teleports the
agent to `rescue.home`, else `start.position`, else the surface of the nearest village, else an operator who
is online, and whispers the operators. It needs the server console password, and waits five minutes before trying again.

```yaml
rescue:
  home: { x: 0, y: 64, z: 0 }   # in the overworld
  # afterFailures: 3
  # enabled: false
```

## Behavior and area

`behavior` is `passive` (acts only when asked or when something happens to it), `active` (the
default: works on its mission) or `wanderer` (active, and explores when it has nothing to do).

`area` keeps the agent inside a box: `min` and `max` corners with `x` and `z`, and optionally `y`.
Movement, mining, placing and chest tools refuse targets outside it, and walking does not path out
of it. It cannot stop the agent being pushed, carried by water, teleported or respawned outside;
it is then told to walk back.

## Start position and equipment

A `start` block teleports the agent to `position` and tops up `equipment` to the listed amounts
each time it joins, including after a restart.
Use `near: { x, z }` instead of `position` to land somewhere on the surface within 16 blocks, such as
in a village; several agents with the same `near` start together. It does not run again after a death.

This uses the server console, so the server needs `enable-rcon=true` and an `rcon.password`, and
the agent needs that password: `RCON_PASSWORD` in `.env`, or an existing Secret named in
`rconSecret` for Kubernetes. The password gives full control of the server and RCON sends it
unencrypted, so keep the port off the internet. The model cannot run commands on it; it can only ask
where a player is. Without the
password the agent starts anyway, where it is and with what it has.

## Appearance

The agent is a player, so it looks like a person. To have others see it as a mob instead, install
[LibsDisguises](https://www.spigotmc.org/resources/libs-disguises-free.81/) (and whatever it
requires) on the server and add:

    appearance:
      disguise: wolf

The disguise is applied over the server console each time the agent spawns, so it needs RCON set up
as for `start` above. The server's reply is logged with `[appearance]`. It changes looks only: for
a bot that also acts like a dog, say so in its `mission`. Removing the block does not remove a
disguise the server has kept; run `undisguiseplayer <name>` in the console.

## Survival

The `sleep` tool uses a bed within 32 blocks and `pick_up_items` collects what is on the ground, such
as after a death; the model decides when, so say so in the `mission`. Code, not the model, hits back
with the best sword carried when a hostile mob in reach hurts the agent, and tells the model where it
died and whether the server let it keep its items.

An agent carrying a bow and arrows shoots with `attack_mob` when the mob is more than 6 blocks away,
and uses the sword up close (and on endermen and breezes, which arrows do not work on). It holds its
fire when a block is in the way, or a player, villager, animal or golem is near the arrow's path.

## Idle tasks

`idle.tasks` is a list of tool calls (`{ tool, args }`) that the agent runs itself, one every
`everySeconds` and in order, without calling the model. They run while nobody in `watch` is online
(`away`) or after the model has called `wait_for_players` (`waiting`). `watch` defaults to
`chat.operators`; if both are empty any player counts, other agents included, so list yourself.

A chat or whisper cuts the current task short. `stop` ends idle tasks until you speak again, and
they do not run while the agent is following someone or waiting to retry a failed model call. Set `checkInMinutes` to let the model take a
turn now and then while you are away. Messages from other agents and game events such as a death
still call the model. A misspelled tool or argument stops the agent at startup.

## Mining

Each agent has one mine and gets stone and ore only from it (`mine` tool); `collect_blocks` only
cuts logs from trees with natural leaves, so log walls are left alone. The mine is a staircase 16 to 24
blocks down, sometimes with landings, then a main tunnel with branches. Depth, branch spacing and
branch length (up to 8) vary from mine to mine, but the layout depends only on the entrance, so it
survives restarts. It is dug only through natural ground and stops at
anything else, at water or lava, at a drop or at the edge of `area`.

The agent announces the entrance in chat when it opens one and records it in the fleet's milestones. By default it
opens where it stands, only if nothing built is within 8 blocks. To choose the place yourself, stand
there, face the way it should go and say `Scout, mine here` (operators only). Mines are at least 16
blocks apart. They are recorded on the server (`data get storage golem:mines`), which needs the
server console password; without it an agent forgets its mine on restart.

Stone and other natural blocks that someone built with look like natural ground, so place a mine
away from stone buildings. Leave `movement.allowDigging` off, or walking will tunnel elsewhere.

## Farming

The `farm` tool harvests ripe wheat, carrots, potatoes and beetroots within 48 blocks and replants
each spot at once. It breaks a crop only if the agent carries the seed, carrot or potato to replant
it. Any farm counts, a player's too; use `area` to keep an agent away from one. `missions/cook.yaml`
is an agent that farms, cooks and feeds the others.

## Behavior notes

- The mission is loaded once, frozen, and sent as the system prompt on every request. Players cannot
  edit it, but a model can still be argued into bending it; code-level limits are the hard ones.
- `chat.operators` restricts who is heard. In offline mode usernames are not verified.
- With `autonomy.enabled`, the agent calls the LLM every `idleSeconds` while idle. That costs money on
  a paid API. It pauses when the model calls `wait_for_players` and on `stop`.
- A failed LLM call is retried after 15 seconds, doubling up to 5 minutes, until the model answers or
  someone says `stop`.
- Walking never digs or places blocks unless `movement` allows it, so some spots are unreachable.
- Walking opens wooden doors and fence gates and closes them behind. Iron doors are walls.
- Mineflayer speaks up to Minecraft 26.1. A newer server needs ViaVersion/ViaBackwards.
- Don't give the bot operator rights unless you mean to.

## Layout

    src/index.ts    connection and chat wiring
    src/agent.ts    system prompt and tool loop
    src/actions.ts  Minecraft tools
    src/area.ts     the box an agent stays in
    src/mine.ts     each agent's mine
    src/build.ts    planned building and the log of build requests
    src/start.ts    start position and equipment, sent over RCON (rcon.ts)
    src/recipes.ts  crafting and smelting recipe lookup
    src/rescue.ts   notices a trapped agent and teleports it out
    src/survival.ts self-defense and the report after a death
    src/archery.ts  aiming the bow and holding fire
    src/players.ts  player location lookups
    src/teleport.ts in-game teleport commands
    src/inbox.ts    event queue
    src/context.ts  shared context between agents (MCP)
    src/knowledge.ts  the fleet's documents and their digest
    src/config.ts   mission file schema
    src/llm.ts      OpenAI-compatible client
    missions/       mission files for local and container runs
    deploy/         Containerfile, Jenkinsfile, Helm chart, Argo CD apps, k3s scripts
    test/           tests

## Check

    make check
