.DEFAULT_GOAL := help
# GNU Make with a POSIX shell; Windows uses Git for Windows sh.exe and native MSVC.
ifeq ($(OS),Windows_NT)
SHELL := sh.exe
else
SHELL := /bin/sh
endif
.NOTPARALLEL:

TASKS := doctor setup dev dev-web check lint format format-check test test-sip test-ui build package ci security audit \
	release-check release-tag audit-schedule audit-unschedule hooks dependency-candidates clean clean-all

.PHONY: help $(TASKS)
help:
	@printf '%s\n' 'Support desktop development' \
	  '  make doctor        Diagnose tools and native prerequisites (read only)' \
	  '  make setup         Install/fetch dependencies from reviewed locks and install the commit hook' \
	  '  make dev           Prepare dependencies and launch the Tauri desktop app' \
	  '  make dev-web       Frontend preview only; native capabilities unavailable' \
	  '  make check         Source contracts, Vue types, and Rust compilation' \
	  '  make lint          ESLint and Rust Clippy' \
	  '  make format        Apply Prettier and Rust formatting' \
	  '  make format-check  Check formatting without edits' \
	  '  make test          Domain/orchestration and Rust tests' \
	  '  make test-sip       Native SIP checks with deterministic local peers' \
	  '  make test-ui       Component and browser interaction tests' \
	  '  make build         Production frontend and native executable (no bundles)' \
	  '  make package       Files of a release for this computer, tried but never published' \
	  '  make package-linux  The Linux AppImage in a container, started on three distributions' \
	  '  make hooks         Install the pre-commit hook (format, lint, secrets)' \
	  'Only for a release, or when asked for by name:' \
	  '  make ci            Formatting, check, lint, all tests, build, and the Linux container image' \
	  '  make ci-linux      The same checks in that container; LINUX_PLATFORM=linux/amd64 for x86_64' \
	  '  make security      Secrets in every commit, HIGH/CRITICAL advisories, workflow lint' \
	  '  make audit         Advisories at every severity, and a list of outdated versions' \
	  '  make release-check  ci, security, audit, version, changelog, and release script tests' \
	  '  make release-tag   Create the tag for the commit that passed make release-check' \
	  'Other:' \
	  '  make dependency-candidates  Re-resolve both locks into dependency-candidates/ for review' \
	  '  make audit-schedule  Run make audit every Monday at 09:00 through launchd (macOS)' \
	  '  make audit-unschedule  Remove that launchd job' \
	  '  make clean         Remove generated build and test output; locks, models, and app data stay' \
	  '  make clean-all     clean, plus node_modules and the Docker images and volumes of the Linux commands'

$(TASKS):
	@node "scripts/tasks.mjs" "$@"

# Empty means the host architecture, which Docker runs without emulation.
LINUX_PLATFORM ?=
.PHONY: ci-linux package-linux
ci-linux package-linux:
	@node "scripts/tasks.mjs" "$@" "$(LINUX_PLATFORM)"

# -----------------------------------------------------------------------------
# GitHub — CLI auth, local repo init, gh repo create, push (override as needed)
# -----------------------------------------------------------------------------

GITHUB_ORG  ?= devsolux
GITHUB_REPO ?= support
GITHUB_FULL ?= $(GITHUB_ORG)/$(GITHUB_REPO)
# Fallback if you add origin by hand instead of gh repo create:
GIT_REMOTE_SSH ?= git@github.com:$(GITHUB_FULL).git

.PHONY: github-check github-auth git-init git-main github-initial-commit \
	github-repo-create github-remote-ssh github-verify github-push github-bootstrap

github-check:
	@command -v git >/dev/null 2>&1 || { echo "error: git is required"; exit 1; }
	@command -v gh >/dev/null 2>&1 || { echo "error: GitHub CLI (gh) is required — https://cli.github.com"; exit 1; }

# Interactive: authenticate gh with GitHub (run once per machine)
github-auth: github-check
	gh auth login

git-init:
	@if test -d .git; then \
		echo "Git repository already initialized (.git exists)."; \
	else \
		git init -b main; \
		echo "Initialized empty Git repository (branch: main)."; \
	fi

# Ensure current branch is named main (no-op if already main)
git-main:
	@git rev-parse --git-dir >/dev/null 2>&1 || { echo "error: not a git repository (run: make git-init)"; exit 1; }
	@BRANCH=$$(git symbolic-ref --short HEAD 2>/dev/null || true); \
	if [ -z "$$BRANCH" ]; then \
		git symbolic-ref HEAD refs/heads/main && echo "Default branch set to main (no commits yet)."; \
	elif [ "$$BRANCH" != "main" ]; then \
		git branch -M main && echo "Renamed branch to main."; \
	else \
		echo "Already on branch main."; \
	fi

# First commit only when there is no history yet
github-initial-commit:
	@git rev-parse --git-dir >/dev/null 2>&1 || { echo "error: not a git repository (run: make git-init)"; exit 1; }
	@if git rev-parse HEAD >/dev/null 2>&1; then \
		echo "Repository already has commits; skipping initial commit."; \
	else \
		git add -A && \
		if git diff --cached --quiet; then \
			echo "Nothing staged to commit; add files or adjust .gitignore, then commit manually."; \
			exit 1; \
		fi && \
		git commit -m "Initial commit" && \
		echo "Created initial commit."; \
	fi

# Create private repo on GitHub and set origin (skips if origin already exists)
github-repo-create: github-check
	@if git remote get-url origin >/dev/null 2>&1; then \
		echo "Remote origin already exists:"; \
		git remote -v; \
		echo "Skipping gh repo create. Run: make github-push"; \
	else \
		gh repo create $(GITHUB_FULL) --private --source=. --remote=origin --push; \
	fi

# Optional: add SSH remote by hand (only if origin is missing)
github-remote-ssh: github-check
	@if git remote get-url origin >/dev/null 2>&1; then \
		echo "Remote origin already set:"; git remote -v; exit 1; \
	fi
	git remote add origin "$(GIT_REMOTE_SSH)"
	@echo "Added origin $(GIT_REMOTE_SSH) — run: git push -u origin main"

github-verify:
	@echo "=== git remote -v ==="
	@git remote -v
	@echo ""
	@echo "=== git branch ==="
	@git branch -a

# Stages all changes, commits with message = short local datetime (YYYYMMDD-HHMMSS) if needed, then pushes.
# Custom message: make github-push GITHUB_COMMIT_MSG='wip'
GITHUB_COMMIT_MSG ?=

github-push: github-check
	@git rev-parse --git-dir >/dev/null 2>&1 || { echo "error: not a git repository"; exit 1; }
	@git remote get-url origin >/dev/null 2>&1 || { echo "error: no origin remote (run: make github-repo-create or github-remote-ssh)"; exit 1; }
	@# Guard against a stale lock left by an interrupted git operation.
	@if test -f .git/index.lock; then \
		echo "warning: found .git/index.lock; removing stale lock"; \
		rm -f .git/index.lock; \
	fi
	@STAMP=$$(date +%Y%m%d-%H%M%S); \
	git add -A; \
	if git diff --cached --quiet; then \
		echo "No changes to commit; pushing."; \
	else \
		if [ -n "$(GITHUB_COMMIT_MSG)" ]; then \
			git commit -m "$(GITHUB_COMMIT_MSG)" && echo "Committed (custom message)."; \
		else \
			git commit -m "$$STAMP" && echo "Committed: $$STAMP"; \
		fi; \
	fi
	git push -u origin main

# Full flow (sequential — safe with make -j): init → main → commit → gh create → verify
github-bootstrap:
	@$(MAKE) github-check
	@$(MAKE) git-init
	@$(MAKE) git-main
	@$(MAKE) github-initial-commit
	@$(MAKE) github-repo-create
	@$(MAKE) github-verify
