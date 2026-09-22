---
status: COMPLETED
completed_at: 2026-09-22
summary: "서비스 간 공통 친구·메시지·접속 상태와 확장 이벤트를 제공하는 독립 chat 서버 구현."
---

# Chat Execution

Canonical: [`AUTH_WEBHOOK_SHARED_CHAT_PLAN.md`](../../../.idea/completed/AUTH_WEBHOOK_SHARED_CHAT_PLAN.md).

- NestJS, PostgreSQL 별도 DB, Redis namespace, REST/SSE. Port 3044, DEPLOY.
- Verified multi-service auth token exchange → short-lived opaque session. No service secrets in clients.
- Auth-directory exact lookup with dedicated chat account.search credential; project display identity only.
- Persistent friends/requests/blocks, idempotent direct messages, sequence pagination and monotonic read markers.
- Multi-service/device online/away/invisible, friend-only presence, logout/expiry, crashed-instance TTL expiry, Redis interruption reconciliation.
- Service-scoped extension delivery requires visible same-service friendship. Legacy game data/UI stays unchanged.
- Build, unit tests and disposable PostgreSQL/Redis integration tests must cover authorization, races, privacy, expiry/reconnect and timestamp ordering. No production database resets or global Redis flush.

## Verification

- Build/typecheck passed. Final unit + isolated PostgreSQL/Redis HTTP/SSE suite: 25 passed, no skips.
- Independent review findings fixed with regression tests: Redis interruption during SSE setup, failed/missed session revalidation, bounded Redis commands, heartbeat races, presence expiry drain, service-only extension delivery and cursor bounds.
- Production dependency audit: zero vulnerabilities. Dockerfile reviewed; Docker build not requested or run.
- Temporary test data/processes cleaned. No real credentials or production rollout. See README for env/onboarding and examples for reusable client integration.
