# chat-api-nest

Auth 계정을 공유하는 서비스들의 친구 관계, 1:1 메시지, 접속 상태 서버다. 인증 서버의 계정/권한/OIDC 책임과 실시간 통신의 저장소 및 배포를 분리한다.

- **Lifecycle**: DEPLOY
- **Status**: active
- **Port**: 3044
- **Auth**: auth-api-nest signed service access token exchange; directory credential serviceKey `chat`

Canonical workspace principles: [`../CLAUDE.md`](../CLAUDE.md), DEVELOPMENT PRINCIPLES. 이 문서를 갱신하고 `AGENTS.md`는 포인터로 유지한다. 기능은 계획 → 구현 → 검토 후 Conventional Commit으로 커밋하며 agent co-author를 추가하지 않는다. 다른 레포에 영향을 주는 변경은 orchestrator에 보고하고, 보고할 수 없으면 `../.idea/`에 handoff를 남긴다. 사용자 결정이 필요한 주요 사안은 해당 작업을 멈추고 orchestrator에게 전달한다.

## Auth Contract

- 서비스 BFF가 보관 중인 auth access token을 `POST /api/session/exchange`로 전달한다. 브라우저/앱에는 반환된 짧은 opaque chat token만 전달한다.
- RS256 signature/JWKS, issuer, expiry, `service:<key>` audience, `https://lafamila.xyz/claims/service.key` 일치 및 `AUTH_ALLOWED_SERVICE_KEYS`를 모두 검증한다. 임의 accountId 입력으로 로그인하지 않는다.
- auth `sub`가 모든 서비스에서 공유하는 계정 ID다. chat token은 SHA-256 해시로만 저장하고 source access token보다 오래 유효하지 않다.
- Chat 자체 OIDC callback/login page는 필요 없다. 이용 서비스의 OIDC 로그인·refresh·access-denied 정책을 그대로 사용한다. Chat은 유효한 허용 서비스의 `visitor`를 포함한 로그인 계정에 열려 있다.
- Chat의 별도 `chat` 서비스 등록은 전역 계정 검색용 backend credential(`account.search`)을 발급받기 위한 것이다. baseline `visitor`/`superadmin` 정의는 auth가 관리한다. Credential이 없으면 이미 chat에 접속한 계정만 조회한다.
- 클라이언트 secret/서비스 credential/OAuth refresh token은 클라이언트에 노출하지 않는다. 기존 game 친구 DB는 자동 이전하지 않는다.

## Ownership And Storage

- PostgreSQL 별도 DB `teddy_chat`: profiles, hashed sessions, friend requests, friendships, blocks, messages, read markers.
- Redis namespace: presence TTL, distributed pub/sub, rate limits. Root compose에는 앱을 추가하지 않는다.
- `src/auth/`: token exchange/session guard. `src/social/`: friendship/directory. `src/messages/`: durable DMs/read state/extensions. `src/realtime/`: presence, SSE, Redis recovery.
- 관계 변경·차단·메시지 인가는 account pair transaction lock을 공유한다. 읽기와 realtime 전달에도 block/privacy 검증을 유지한다.
- 일반 DM은 계정 전체에 전달된다. 서비스 전용 extension은 친구이며 양쪽이 같은 서비스에서 visible online/away일 때만 허용하고 해당 서비스의 연결에만 전달한다. 게임 초대 수락 등 도메인 인가는 게임 서버가 담당한다.
- `online`/`away`/`invisible` preference는 계정별 영속 상태다. 실제 online 여부는 살아 있는 연결로 판단한다. Invisible은 offline과 빈 service 목록으로만 보인다.
- Redis pub/sub는 durable delivery가 아니다. SSE 재연결 때 친구·요청·메시지 목록을 재조회한다. DB message sequence cursor와 clientMessageId로 누락/중복을 처리한다.

## Commands And Review

Node 24 권장. `npm ci`, `npm run start:dev`, `npm run build`, `npm test`.

Integration: `CHAT_INTEGRATION_TESTS=1 TEST_DATABASE_URL=postgres://.../chat_test_isolated TEST_REDIS_URL=redis://localhost:6379 npm test`. 테스트 DB는 폐기 가능한 전용 DB여야 한다. 기존 사용자 DB에 테스트를 실행하거나 Redis FLUSHDB를 실행하지 않는다.

검토 기준: build와 기본 테스트, 격리 PostgreSQL/Redis 통합 테스트, issuer/audience/expiry, 친구 인가·차단 경쟁, 메시지 멱등성·cursor/read marker, 복수 서비스 presence·invisible, 서비스 전용 이벤트 격리, 로그아웃/만료/Redis 재연결 복구. 실행 테스트는 로컬 Node로 하고 Docker build는 사용자가 요청했을 때만 진행한다. 테스트 후 직접 시작한 프로세스만 종료한다.

REST/SSE 세부 규격과 환경변수는 [README.md](README.md), 재사용 가능한 fetch 클라이언트는 [examples](examples/README.md)를 따른다.
