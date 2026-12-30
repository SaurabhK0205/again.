# again.

*Some voices deserve another listen.*

`again.` is a calm, privacy-first voice-note preservation bot (Instagram Messaging MVP). People forward or send meaningful voice notes to `again.` so they can preserve the original audio, organize it with user-chosen labels, and replay it on demand without turning personal recordings into an AI-processing product.

---

## Current Project Phase

**Phase 0 — Instagram Feasibility Verified (Ingestion) / Architecture Pivot**

- **Verified Live (2026-12-29):** Both **direct** (`mp4/m4a`, 29,028 B) and **forwarded** (`ogg`, 23,445 B) Instagram voice notes deliver `attachments[].type === 'audio'` with a downloadable `lookaside.fbsbx.com` URL when fetched with `Authorization: Bearer` + a non-edge `User-Agent`.
- **Verified Live (2026-12-30):** End-to-end **Outbound Replay** passed (`200 OK` on direct `.m4a` and `.ogg` -> `.m4a` compatibility copy served from Backblaze B2 via `/media/r/:token`).
- **Cloudflare Workers & R2 Dropped:** Removed from the target architecture because Cloudflare R2 requires a payment card even for the free tier.
- **Next Milestone:** Provision Supabase PostgreSQL and implement P0 core persistence (`webhook_events`, `recordings`, `recent`, `play`, `delete`).

---

## Target Architecture Direction

- **Backend Runtime:** Node.js (v24+) + TypeScript + Hono (portable HTTP server)
- **Durable Async Processing:** Supabase PostgreSQL `webhook_events` inbox with `FOR UPDATE SKIP LOCKED` leases
- **Audio Storage:** Backblaze B2 (10 GB free forever, no credit card required, S3-compatible API, private bucket)
- **Database:** Supabase PostgreSQL (`@supabase/supabase-js` over HTTPS)
- **Testing:** Vitest + PostgreSQL concurrency tests

---

## Documentation (`docs/`)

- [Engineering Reconnaissance](docs/engineering-reconnaissance.md)
- [Product Requirements (PRD)](docs/PRD.md)
- [Platform Feasibility](docs/feasibility.md)
- [Technology Stack](docs/technology-stack.md)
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
