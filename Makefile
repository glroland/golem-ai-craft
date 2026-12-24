AGENT  ?= scout
ENV    ?= ocp
SERVER ?= evolved.home.glroland.com:25565
MISSION = missions/$(AGENT).yaml

.DEFAULT_GOAL := help
.PHONY: help install run ping new test typecheck check clean image up logs down chart deploy-k3s

help: ## Show this help
	@grep -E '^[a-z0-9-]+:.*## ' $(MAKEFILE_LIST) | awk -F':.*## ' '{printf "  make %-10s %s\n", $$1, $$2}'

install: node_modules ## Install dependencies

node_modules: package.json package-lock.json
	npm install
	@touch node_modules

run: node_modules ## Start an agent (AGENT=scout)
	@test -f $(MISSION) || { echo "no $(MISSION); create it with: make new AGENT=$(AGENT)"; exit 1; }
	node --env-file-if-exists=.env --import tsx src/index.ts $(MISSION)

new: ## Create a mission file from the example (AGENT=name)
	@test ! -e $(MISSION) || { echo "$(MISSION) already exists"; exit 1; }
	cp missions/example.yaml $(MISSION)
	@echo "edit $(MISSION) (name, mission, server, model)"

ping: node_modules ## Show the server version (SERVER=host:port)
	@npm run --silent ping -- $(SERVER)

test: node_modules ## Run tests
	@npm test

typecheck: node_modules ## Type check
	@npm run --silent typecheck

check: typecheck test ## Type check and test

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

clean: ## Remove installed dependencies
	rm -rf node_modules
