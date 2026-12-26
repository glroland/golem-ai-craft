AGENT  ?= scout
ENV    ?= ocp
SERVER ?= evolved.home.glroland.com:25565
TO     ?= local
FROM   ?= scout
AGENTS ?= golem-dev
MISSION = missions/$(AGENT).yaml
# Logs and temporary files from local dev and test runs.
TARGET = $(CURDIR)/target
TMP    = $(TARGET)/tmp
LOGS   = $(TARGET)/logs

.DEFAULT_GOAL := help
.PHONY: add-agent remove-agent help install console run ping new test typecheck check clean secret image up logs down chart deploy-k3s

help: ## Show this help
	@grep -E '^[a-z0-9-]+:.*## ' $(MAKEFILE_LIST) | awk -F':.*## ' '{printf "  make %-10s %s\n", $$1, $$2}'

# Not exported for the container and deploy targets: a long TMPDIR breaks ssh control sockets.
install run console ping test typecheck check: export TMPDIR = $(TMP)
install run console ping test typecheck check: export npm_config_logs_dir = $(LOGS)/npm

$(TMP) $(LOGS):
	@mkdir -p $@

install: $(TMP) node_modules ## Install dependencies

node_modules: package.json package-lock.json
	npm install
	@touch node_modules

run: $(TMP) $(LOGS) node_modules ## Start an agent (AGENT=scout)
	@test -f $(MISSION) || { echo "no $(MISSION); create it with: make new AGENT=$(AGENT)"; exit 1; }
	@# tee -i survives Ctrl-C, so the shutdown messages are logged too.
	@log="$(LOGS)/$(AGENT)-$$(date +%Y%m%d-%H%M%S).log"; echo "logging to $$log"; \
	bash -c 'set -o pipefail; node --env-file-if-exists=.env --import tsx src/index.ts "$$1" 2>&1 | tee -i "$$2"' run "$(MISSION)" "$$log"

console: $(TMP) node_modules ## Web console for one local agent run with VIEWER_PORT=3007 CHAT_PORT=3008
	@node --env-file-if-exists=.env --import tsx src/console/server.ts $(BOTS)

new: ## Create a mission file from scout.yaml (AGENT=name)
	@test ! -e $(MISSION) || { echo "$(MISSION) already exists"; exit 1; }
	cp missions/scout.yaml $(MISSION)
	@echo "edit $(MISSION) (name, mission, server, model)"

ping: $(TMP) node_modules ## Show the server version (SERVER=host:port)
	@npm run --silent ping -- $(SERVER)

test: $(TMP) node_modules ## Run tests
	@npm test

typecheck: $(TMP) node_modules ## Type check
	@npm run --silent typecheck

check: typecheck test ## Type check and test

add-agent: node_modules ## Add an agent to the Helm values (AGENT=name FROM=scout)
	@test "$(origin AGENT)" != file || { echo "name the agent: make add-agent AGENT=name"; exit 1; }
	@node --import tsx deploy/agent.ts add $(AGENT) --from $(FROM)

remove-agent: node_modules ## Remove an agent from the Helm values (AGENT=name)
	@test "$(origin AGENT)" != file || { echo "name the agent: make remove-agent AGENT=name"; exit 1; }
	@node --import tsx deploy/agent.ts remove $(AGENT)

secret: ## Set up Split Brain agent secrets (TO=local|ocp|k3s AGENTS="golem-dev")
	@deploy/split-brain-secret.sh $(TO) $(AGENTS)

image: ## Build the container image
	@deploy/run.sh build

up: ## Build and start an agent in a container (AGENT=scout)
	@deploy/run.sh up $(AGENT)

logs: ## Follow a containerized agent (AGENT=scout)
	@deploy/run.sh logs $(AGENT)

down: ## Stop a containerized agent (AGENT=scout)
	@deploy/run.sh down $(AGENT)

chart: ## Lint and render the Helm chart (ENV=ocp|k3s)
	@helm lint deploy/helm/golem-ai-craft -f deploy/helm/golem-ai-craft/values-$(ENV).yaml
	@helm template golem-ai-craft deploy/helm/golem-ai-craft -f deploy/helm/golem-ai-craft/values-$(ENV).yaml

deploy-k3s: ## Load the image onto the k3s node and deploy
	@deploy/deploy-k3s.sh

clean: ## Remove installed dependencies and target/
	rm -rf node_modules target
