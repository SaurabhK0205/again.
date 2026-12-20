# Risk Register — again.

**Last Updated:** 2026-12-20

---

## 1. Platform & Feasibility Risks

| Risk | Severity | Status | Mitigation |
| :--- | :--- | :--- | :--- |
| **Instagram blocks or strips audio from *forwarded* voice notes** | **Critical** | **UNVERIFIED** | Run Day-0 live webhook spike immediately after Meta App creation before writing full P0 pipeline. |
| **Meta `payload.url` expires before download** | High | Partially Verified (~5m window) | Enqueue immediately after persisting webhook; Queue consumer downloads with 15s timeout and retries; notify user honestly if expired. |
| **Meta App Review rejection for `instagram_manage_messages`** | High | **BLOCKED** (no app yet) | Follow Reeler's proven checklist: English UI, clear screencast, live privacy/data-deletion URLs, no `HUMAN_AGENT` abuse. |
| **24-hour messaging window blocks proactive messages** | Medium | Verified | Strictly on-demand replay in MVP; never fake delivery or misuse tags. |

---

## 2. Infrastructure & Cost Risks

| Risk | Severity | Mitigation |
| :--- | :--- | :--- |
| **Workers Free 10ms CPU limit exceeded during 16 MB SHA-256 / streaming** | High | Budget **$5/mo Workers Paid** (up to 5 min CPU + Queues) for production. |
| **Supabase Free Tier has NO automated backups & pauses after 7 days** | **Critical** | Never run production user data without backups; upgrade to **Supabase Pro ($25/mo)** before public launch. |
| **Unsustainable free-tier growth without revenue** | Medium | Enforce 250 MB / 500 clip fair-use quota per user; reject new uploads gracefully without deleting existing clips. |

---

## 3. Security & Privacy Risks

| Risk | Severity | Mitigation |
| :--- | :--- | :--- |
| **Server-side access to audio (Not zero-knowledge)** | High | Drop any "zero-knowledge" marketing claim. Encrypt in transit (TLS) and at rest (R2/Supabase), restrict operator access, and never use audio for AI/ads/analytics. |
| **Webhook spoofing (`X-Hub-Signature-256` bypass)** | Critical | Fail closed on missing/invalid signature using `crypto.subtle` constant-time verification against raw request bytes. |
| **Cross-user audio/metadata leak (IDOR)** | Critical | Never expose public R2 URLs; enforce `user_id` ownership in every SQL RPC and signed `/media/replay` token check. |
| **Account takeover via weak 4-digit PIN or insecure recovery** | High | Reject 4-digit PINs. Use IGSID as primary principal and a high-entropy recovery secret (hashed) for account migration. |
| **Orphaned R2 objects or DB/R2 drift on partial failure** | Medium | Use deterministic `r2Key`, idempotent `source_mid` unique constraint, Queue DLQ, and compensating R2 delete on permanent failure. |
| **Secrets or audio URLs leaked in logs** | High | Structured logger with explicit allowlist of safe fields (`eventId`, `status`, `durationMs`); never log bodies, URLs, tokens, or audio bytes. |

---

## 4. Design & Usability Risks

| Risk | Severity | Mitigation |
| :--- | :--- | :--- |
| **Users forget recording IDs (`AG-0001`)** | Medium | Support `recent`, `play <label>`, and `play <label> latest` in P1. |
| **Silent failure when Meta URL expires or quota is full** | High | Always send a clear, calm DM explaining what happened and what the user can do next. |
