# Shortcuts for setting up, running and trying out the project. `make` (or `make help`) lists them.
# Needs: Node.js 20.12+, npm, and Docker (or your own PostgreSQL: add USE_DOCKER=0).
# Windows: run from Git Bash or WSL (see "Try it yourself" in README.md).

USE_DOCKER ?= 1
SKU ?=
QTY ?= 2

.DEFAULT_GOAL := help
.PHONY: help setup install env db-up db-wait db-down migrate seed build start demo listings \
        typecheck test test-e2e test-all check simulate-shopee-order simulate-lazada-order

help: ## Show this list
	@grep -E '^[a-zA-Z0-9_-]+:.*## ' $(MAKEFILE_LIST) | awk 'BEGIN {FS = ":.*## "}; {printf "  \033[36mmake %-24s\033[0m %s\n", $$1, $$2}'

setup: install env db-up migrate seed ## One-time setup: dependencies, .env, database, schema, catalogue and listings
	@echo ""
	@echo "Setup done. Next: 'make start' (API on http://localhost:3000), then in another terminal 'make simulate-shopee-order'."

install: ## Install npm dependencies
	npm install

env: ## Create .env from .env.example (keeps an existing .env)
	@if [ -f .env ]; then echo ".env already exists, keeping it"; else cp .env.example .env && echo "created .env from .env.example"; fi

db-up: ## Start PostgreSQL in Docker and wait until it accepts connections (skipped with USE_DOCKER=0)
ifeq ($(USE_DOCKER),1)
	docker compose up -d postgres
	@$(MAKE) --no-print-directory db-wait
else
	@echo "USE_DOCKER=0: using the PostgreSQL in DATABASE_URL (.env)"
endif

db-wait:
	@printf "waiting for PostgreSQL"; \
	for i in $$(seq 1 30); do \
	  if docker compose exec -T postgres pg_isready -U postgres >/dev/null 2>&1; then echo " ready"; exit 0; fi; \
	  printf "."; sleep 1; \
	done; echo " timed out"; exit 1

db-down: ## Stop the Docker PostgreSQL (data is kept in a Docker volume)
	docker compose down

migrate: ## Create or update the database schema
	npx prisma migrate deploy

seed: ## Load the provider catalogue, pricing rule and listings (safe to run again)
	npm run seed

build: ## Compile TypeScript to dist/
	npm run build

start: build ## Start the API on http://localhost:3000 with background workers (Ctrl+C to stop)
	npm start

demo: ## Run the scripted walkthrough of every scenario (adds demo orders to the database)
	npm run demo

listings: ## Print how products are grouped into listings per channel
	npm run listings:print

typecheck: ## Type-check the whole project
	npm run typecheck

test: ## Unit tests (no database needed)
	npm test

test-e2e: ## End-to-end tests (uses a throwaway schema in TEST_DATABASE_URL, removed afterwards)
	npm run test:e2e

test-all: ## Unit and end-to-end tests
	npm run test:all

check: typecheck test test-e2e ## Type-check, then every test

simulate-shopee-order: ## Send a signed fake Shopee order to the running server (SKU=... QTY=... optional)
	npx tsx scripts/simulate.ts shopee --sku="$(SKU)" --qty="$(QTY)"

simulate-lazada-order: ## Send a signed fake Lazada order to the running server (SKU=... QTY=... optional)
	npx tsx scripts/simulate.ts lazada --sku="$(SKU)" --qty="$(QTY)"
