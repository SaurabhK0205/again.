# again.

*Some voices deserve another listen.*

`again.` is a calm, privacy-first voice-note preservation bot (Instagram Messaging MVP). People forward or send meaningful voice notes to `again.` so they can preserve the original audio, organize it with user-chosen labels, and replay it on demand without turning personal recordings into an AI-processing product.

---

## Current Project Phase

**Phase 0 — Architecture & Feasibility Baseline (Pre-Implementation)**

- Application development has **not** started, and `again.` is **not** production-ready.
- Instagram Messaging API integration has **not** been tested live yet.
- **Primary Unresolved Blocker:** Whether Instagram Messaging API delivers a downloadable audio attachment when a user **forwards** a voice note from another 1:1 DM thread to the bot account. Verifying this via a minimal staging spike (`docs/instagram-feasibility-spike.md`) is the immediate next milestone once test credentials are provisioned.

---

## Proposed Architecture Direction

- **Edge / API / Queue Consumer:** Cloudflare Workers-native TypeScript + Hono
- **Durable Async Ingestion:** Cloudflare Queues + 1-minute Workers Cron reconciliation
- **Audio Storage:** Cloudflare R2 (private bucket, original audio preserved, no permanent public URLs)
- **Database & Durable State:** Supabase PostgreSQL (`@supabase/supabase-js` over HTTPS)
- **Testing:** Vitest + `@cloudflare/vitest-pool-workers` + PostgreSQL concurrency tests

---

## Documentation (`docs/`)

- [Engineering Reconnaissance](docs/engineering-reconnaissance.md)
- [Product Requirements (PRD)](docs/PRD.md)
- [Platform Feasibility](docs/feasibility.md)
- [Technology Stack](docs/technology-stack.md)
- [Cloudflare Architecture](docs/cloudflare-architecture.md)
- [System Architecture](docs/architecture.md)
- [Database Design](docs/database-design.md)
- [Failure Recovery & Queue Reconciliation](docs/failure-recovery.md)
- [Media Streaming & Replay Security](docs/media-security.md)
- [Cost Model](docs/cost-model.md)
- [Design System & Messaging UX](docs/design-system.md)
- [Instagram Feasibility Spike](docs/instagram-feasibility-spike.md)
- [Phase 0 Readiness](docs/phase-0-readiness.md)
- [Roadmap](docs/roadmap.md)
- [Risk Register](docs/risks.md)
- Agent Rules: [AGENTS.md](AGENTS.md) · [CLAUDE.md](CLAUDE.md)
