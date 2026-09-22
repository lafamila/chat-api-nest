# chat-api-nest

Auth 계정을 사용하는 여러 서비스에서 공유하는 친구·메시지·접속 상태 API. NestJS, PostgreSQL, Redis, REST + SSE를 사용한다. 기본 포트는 `3044`다.

## 실행

Node 24, PostgreSQL, Redis가 필요하다. 기존 공유 PostgreSQL에 **별도 DB `teddy_chat`**를 생성하고 `.env.example`을 기준으로 `.env`를 설정한다. 시작 시 이 DB에 chat 테이블과 인덱스를 생성한다. auth/game/Todo DB를 `DATABASE_URL`로 지정하지 않는다.

```bash
npm ci
npm run start:dev
# http://localhost:3044/api/health
```

- `DATABASE_URL`: chat 전용 DB.
- `REDIS_URL`, `REDIS_PREFIX`: 공유 Redis 주소와 독립 namespace.
- `AUTH_ISSUER_URL`: access token의 실제 issuer와 정확히 일치해야 한다.
- `AUTH_JWKS_URL`: 접근 가능한 auth JWKS 주소. 기본 `/oauth/jwks`; issuer를 바꿔 내부 주소를 대체하지 않는다.
- `AUTH_ALLOWED_SERVICE_KEYS`: chat token으로 교환할 수 있는 서비스 목록. 기본 예제는 game-platform/body-lab/todo다.
- `CHAT_ALLOWED_ORIGINS`: 브라우저 소비 서비스의 정확한 origin 목록. native 앱에는 CORS가 적용되지 않는다.
- `AUTH_API_BASE_URL`, `AUTH_SERVICE_KEY=chat`, `AUTH_SERVICE_KEY_ID`, `AUTH_SERVICE_SECRET`: 전역 계정 검색을 위한 chat 전용 credential. 없으면 기존 chat 계정에서만 검색한다.
- `CHAT_SESSION_TTL_SECONDS`: 기본 900초. 원본 access token 만료가 더 빠르면 그 시간에 만료된다.
- `PRESENCE_HEARTBEAT_SECONDS`/`PRESENCE_TTL_SECONDS`: 기본 25초/75초.
- 나머지 timeout·페이지 크기·요청 제한은 `.env.example` 참조.

`.env`는 커밋하지 않는다. Production에서는 HTTPS와 reverse proxy의 SSE buffering 비활성화 및 충분한 idle timeout을 설정한다. DB/Redis 주소는 컨테이너에서 실제 접근 가능한 주소를 사용한다.

## 서비스 연결

1. 기존 서비스에서 auth OIDC 로그인 및 refresh를 처리한다.
2. 서비스 서버가 보관 중인 access token을 `POST /api/session/exchange`의 Bearer header에 전달한다.
3. 반환된 `{token, sessionId, expiresAt, serviceKey, account}`를 해당 로그인 클라이언트에 전달한다. 원본 auth access/refresh token은 전달하지 않는다.
4. 이후 REST 및 SSE 요청은 `Authorization: Bearer <chat token>`을 사용한다.
5. 만료되면 기존 서비스 서버를 통해 다시 교환한다. 로그아웃 시 `DELETE /api/session/current`를 호출하고 SSE를 종료한다.

`game-platform-api-nest`의 `POST /api/chat/session`이 실제 BFF 예제다. Game 서버의 `CHAT_API_URL`을 이 서버 주소로 설정한다. 브라우저가 접속할 chat 공개 주소는 별도로 설정한다.

전역 계정 검색은 auth `/service`에서 다음 사양으로 chat 자체를 등록·승인하고 발급되는 credential을 chat 서버에 설정한다. OIDC client는 필요하지 않다.

```json
{
  "serviceKey": "chat",
  "name": "Shared Chat",
  "description": "Cross-service friends, direct messages and presence",
  "permissions": [],
  "oidcClients": [],
  "serviceCredentials": [
    { "name": "chat-directory", "scopes": ["account.search"] }
  ]
}
```

친구/메시지의 identity는 auth의 계정 ID다. 같은 계정으로 여러 서비스에서 연결하면 같은 친구·대화 목록을 받는다. 기존 game 친구/초대/이모티콘 데이터와 UI는 자동으로 교체하지 않는다.

## REST API

모든 경로는 `/api` 기준이다. `/health`와 `/session/exchange`를 제외하면 chat Bearer session이 필요하다.

| Method | Path | Body / 동작 |
| --- | --- | --- |
| GET | `/health` | liveness |
| POST | `/session/exchange` | auth access token → chat session |
| DELETE | `/session/current` | 현재 chat session 폐기 |
| GET / PATCH | `/profile` | 본인 profile 조회 / `{name}` |
| GET | `/accounts/lookup?loginId=...` | 정확한 ID 검색. `name` 검색도 지원; 둘 중 하나만 지정 |
| GET | `/friend-requests` | `{incoming, outgoing}` |
| POST | `/friend-requests` | `{accountId}` |
| POST | `/friend-requests/:id/accept` | 받은 요청 수락 |
| POST | `/friend-requests/:id/reject` | 받은 요청 거절 |
| POST | `/friend-requests/:id/cancel` | 보낸 요청 취소 |
| GET | `/friends` | `{friends}` |
| DELETE | `/friends/:accountId` | 친구 해제 |
| GET / POST | `/blocks` | 차단 목록 / `{accountId}` 차단 |
| DELETE | `/blocks/:accountId` | 차단 해제. 친구 관계는 자동 복구하지 않음 |
| POST | `/messages` | `{recipientAccountId, clientMessageId, body}` |
| GET | `/messages/:accountId?limit=30&cursor=...` | 최신순 메시지와 `nextCursor`(더 오래된 페이지) |
| GET | `/conversations` | 대화 목록·최신 메시지·안 읽은 개수 |
| POST | `/conversations/:accountId/read` | `{messageId}` 읽음 표시 |
| GET | `/presence` | 친구들의 `{accountId, status, services}` |
| PATCH | `/presence/preference` | `{status: "online" | "away" | "invisible"}` |
| POST | `/presence/heartbeat` | `{connectionId}`; 연결 세션의 소유권 검사 |
| GET | `/events` | SSE, Authorization header 필요 |
| POST | `/extension-events` | `{recipientAccountId, type, payload}` |

메시지는 accepted friend 사이에서만 교환할 수 있다. `clientMessageId`는 송신 계정 기준 멱등 키다. 같은 키와 내용으로 재시도하면 기존 메시지를 반환하고, 다른 내용/상대방으로 재사용하면 409다. `body` 최대 4,000자, extension payload 최대 16KiB, 페이지 최대 100개다.

## Realtime And Privacy

SSE는 `event: <type>`과 JSON `data: {type, occurredAt, data}` 형식이다. `ready`의 data에는 `connectionId`, heartbeat 간격, session 만료 시간이 포함된다. 이벤트는 메시지/친구 요청/읽음/presence 변경과 `extension.event`를 전달한다. 실제 이벤트 이름과 필드 사용 예제는 [공통 클라이언트](examples/README.md)를 따른다.

- Online은 살아 있는 SSE 연결이 있다는 뜻이다. 한 서비스에서 로그아웃해도 다른 연결이 살아 있으면 online이다.
- Away는 표시 상태이며 연결을 끊지 않는다. Invisible은 상대방에게 offline과 빈 서비스 목록으로만 보인다.
- 차단하면 친구 관계와 pending 요청을 해제하고 메시지·접속 상태 접근도 차단한다.
- Extension은 두 친구가 **같은 서비스에서 visible 상태**일 때만 보내고, 상대방의 **그 서비스 연결에만** 전달한다. 게임 초대 수락/게임 시작 권한은 게임 서버가 다시 검사한다.
- Redis pub/sub 알림은 재생되지 않는다. 재연결 때 friends/requests/conversations를 다시 읽고, 최신 message 페이지부터 마지막으로 본 메시지까지 조회·중복 제거한다.
- Redis 연결이 끊어지면 SSE를 닫아 클라이언트가 재인증·재조회하도록 한다. 모바일이 suspend되거나 서버가 종료되면 TTL 이후 offline이 된다.
- Chat session은 원본 token의 만료를 따르며 auth token을 매 요청마다 introspection하지 않는다. 서비스 로그아웃 시 chat session 폐기를 호출한다. 폐기 요청이 실패하면 원래 짧은 만료 시간이 상한이다.

## 검증

```bash
npm run build
npm test
# 별도로 만든 폐기 가능한 테스트 DB만 지정한다.
CHAT_INTEGRATION_TESTS=1 \
TEST_DATABASE_URL=postgres://postgres:postgres@localhost:5432/chat_test_isolated \
TEST_REDIS_URL=redis://localhost:6379 npm test
```

Integration test는 지정한 테스트 DB의 chat 테이블을 초기화한다. Redis는 테스트 전용 임의 namespace만 사용하며 shared DB를 flush하지 않는다. JWT 검증, 계정 범위, 친구 요청/차단, 메시지 멱등성·pagination·읽음, 여러 서비스 presence, invisible, 전용 이벤트 격리 및 Redis 장애 복구를 검증한다.

## 배포

독립 repo의 `Dockerfile`을 사용한다. Root compose에 이 앱을 추가하지 않는다.

```bash
docker build -t chat-api-nest .
docker run -d --name teddy-chat-api --restart unless-stopped \
  --env-file .env -p 3044:3044 chat-api-nest
```

실제 공개 도메인과 HTTPS는 배포 시 정한다. [개발 규칙](CLAUDE.md), [워크스페이스 연동 안내](../.docs/auth-chat-integration.md), [전체 계획](../.idea/completed/AUTH_WEBHOOK_SHARED_CHAT_PLAN.md) 참조.
