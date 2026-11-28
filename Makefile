.PHONY: help up down restart build ps logs logs-app logs-cf cf-restart db-shell whitelist install dev build-client
.DEFAULT_GOAL := help

help: ## Show available targets
	@grep -E '^[a-zA-Z0-9_-]+:.*?## .*$$' $(MAKEFILE_LIST) | awk 'BEGIN {FS = ":.*?## "}; {printf "  \033[36m%-14s\033[0m %s\n", $$1, $$2}'

up: ## Build and start all services in background
	docker compose up -d --build

down: ## Stop and remove containers and networks
	docker compose down

restart: ## Restart all services
	docker compose restart

build: ## Build Docker images
	docker compose build

ps: ## Show service status
	docker compose ps

logs: ## Follow logs for all services
	docker compose logs -f

logs-app: ## Follow controller logs
	docker compose logs -f controller

logs-cf: ## Follow cloudflared logs
	docker compose logs -f cloudflared

cf-restart: ## Restart cloudflared tunnel
	docker compose restart cloudflared

db-shell: ## Open Postgres psql shell
	docker compose exec postgres psql -U pres -d pres

whitelist: ## List whitelisted Discord IDs in Postgres
	docker compose exec postgres psql -U pres -d pres -c 'SELECT "discordId", note, "addedBy", "createdAt" FROM whitelist ORDER BY "createdAt" DESC;'

install: ## Install dependencies with Bun
	bun install

dev: ## Start local Bun dev server
	bun run dev

build-client: ## Build frontend assets with Vite
	bun run build
