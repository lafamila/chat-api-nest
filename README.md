# chat-api-nest

[Chat](https://chat.lafamila.xyz)은 OhAuth 계정으로 친구·1:1 메시지·접속 상태를 공유하는 웹 메신저와 API다. 같은 NestJS 서비스가 개인 메신저와 최고 관리자용 서비스 설정을 제공한다. PostgreSQL, Redis, REST + SSE를 사용하고 기본 포트는 `3044`다.

## 실행

Node 24, PostgreSQL, Redis가 필요하다. 기존 공유 PostgreSQL에 **별도 DB `teddy_chat`**를 생성하고 `.env.example`을 기준으로 `.env`를 설정한다. 시작 전 [웹 설정](#웹-로그인과-관리)을 채우거나 교환 전용이면 웹 키 5개를 생략한다. 시작 시 이 DB에 chat 테이블과 인덱스를 생성한다. auth/game/Todo DB를 `DATABASE_URL`로 지정하지 않는다.

```bash
npm ci
npm run start:dev
# http://localhost:3044/api/health
```

- `DATABASE_URL`: chat 전용 DB.
- `REDIS_URL`, `REDIS_PREFIX`: 공유 Redis 주소와 독립 namespace.
- `AUTH_ISSUER_URL`: access token의 실제 issuer와 정확히 일치해야 한다.
- `AUTH_JWKS_URL`: 접근 가능한 auth JWKS 주소. 기본 `/oauth/jwks`; issuer를 바꿔 내부 주소를 대체하지 않는다.
- `AUTH_API_BASE_URL`: 토큰 교환, 전역 계정 검색 및 서비스 목록 조회에 쓰는 OhAuth 서버 주소.
- `CHAT_ALLOWED_ORIGINS`: 다른 origin의 브라우저가 Chat API에 직접 접근할 때만 설정한다. 같은 origin의 내장 웹, BFF 및 native 앱은 불필요하다.
- `CHAT_SESSION_TTL_SECONDS`: 기본 900초. 원본 access token 만료가 더 빠르면 그 시간에 만료된다.
- `PRESENCE_HEARTBEAT_SECONDS`/`PRESENCE_TTL_SECONDS`: 기본 25초/75초.
- 나머지 timeout·페이지 크기·요청 제한은 `.env.example` 참조.

`.env`는 커밋하지 않는다. Production에서는 HTTPS와 reverse proxy의 SSE buffering 비활성화 및 충분한 idle timeout을 설정한다. DB/Redis 주소는 컨테이너에서 실제 접근 가능한 주소를 사용한다.

## 웹 로그인과 관리

로컬 웹은 `CHAT_PUBLIC_URL=http://localhost:3044`로 켠다. 로컬 OhAuth에 `chat-web`의 `http://localhost:3044/auth/callback`과 로그아웃 후 `http://localhost:3044/login`을 등록한다. 콜백은 공개 origin에서 파생한다. 운영 신청서에 로컬 URI를 섞지 않는다.

- `CHAT_OIDC_CLIENT_ID=chat-web`, `CHAT_OIDC_CLIENT_SECRET`: 승인된 confidential client. 서버가 PKCE S256으로 로그인하고 토큰을 갱신한다. 브라우저는 HttpOnly 세션 쿠키와 [웹 세션용 CSRF 토큰](#내장-웹-전용)을 사용한다.
- `CHAT_WEB_ENCRYPTION_KEY`: `openssl rand -hex 32`로 한 번 생성한 64자리 hex. 재시작·재배포 시 유지한다.
- `AUTH_SERVICE_KEY=chat`, `AUTH_SERVICE_KEY_ID`, `AUTH_SERVICE_SECRET`: 웹에는 `account.search`와 `service.read`가 모두 승인된 단일 서버 credential이 필요하다.
- `CHAT_SERVICE_WEBHOOK_SECRET`: 서비스 변경 서명 검증용 별도 승인값(32자 이상). 운영 웹 필수.

웹 없이 기존 BFF 교환만 운영하려면 위의 새 `CHAT_PUBLIC_URL`, `CHAT_OIDC_CLIENT_ID`, `CHAT_OIDC_CLIENT_SECRET`, `CHAT_WEB_ENCRYPTION_KEY`, `CHAT_SERVICE_WEBHOOK_SECRET` 다섯 개를 모두 생략한다. 이때 directory ID와 secret도 둘 다 생략하면 Chat에 이미 알려진 계정만 검색한다.

로그인한 모든 계정은 `visitor`를 포함해 자기 친구와 대화를 사용할 수 있다. OhAuth 전역 최고 관리자는 관리 콘솔에서 시작하며 자기 메신저로 이동할 수 있다. 다른 사람의 대화를 열람할 수 없다. `requireSuperadminOtp=true`인 클라이언트에 로그인하는 전역 최고 관리자만 OTP 확인 대상이다. 같은 계정·브라우저에서 실제 검증 후 **900초 미만**일 때만 재입력을 생략한다. 서비스 등급 문자열이나 토큰 갱신은 OTP 증명이 아니다.

## 서비스 연결

OhAuth는 서비스 등록과 상태를, Chat DB는 외부 서비스별 기능 허용 여부를 관리한다. 관리 콘솔에서 서비스 목록을 새로고침하고 활성 서비스에 필요한 기능만 켠 뒤 변경 이력을 확인한다. 새 서비스는 기본 OFF다. 내장 `chat`은 별도로 동작하며 외부 교환이나 정책 변경 대상이 아니다.

- 전체 OFF → 모든 기능 OFF. 친구 OFF → 메시지·접속 상태·전용 이벤트 OFF. 접속 상태 OFF → 전용 이벤트 OFF. 메시지와 전용 이벤트는 독립적이다.
- 전체 차단은 해당 서비스의 세션을 폐기한다. 기능 변경 시 해당 서비스의 SSE를 닫고 이후 요청에 새 정책을 적용한다. 다른 서비스의 세션과 기존 친구·대화 이력은 유지한다. 기능별 재배포는 필요 없다.
- 기존 설치만 첫 DB 초기화 때 종전 `AUTH_ALLOWED_SERVICE_KEYS`를 한 번 이관한다(`chat` 제외). 빈 목록도 이관 완료로 기록한다. 이후 환경변수를 제거하고, 빠진 서비스는 콘솔에서 켠다. 재시작해도 환경변수로 덮어쓰지 않는다.

### 외부 BFF

1. 기존 서비스에서 auth OIDC 로그인 및 refresh를 처리한다.
2. 서비스 서버가 보관 중인 access token을 `POST /api/session/exchange`의 Bearer header에 전달한다.
3. 반환된 `{token, sessionId, expiresAt, serviceKey, account}`를 해당 로그인 클라이언트에 전달한다. 원본 auth access/refresh token은 전달하지 않는다.
4. 이후 REST 및 SSE 요청은 `Authorization: Bearer <chat token>`을 사용한다.
5. 만료되면 기존 서비스 서버를 통해 다시 교환한다. 로그아웃 시 `DELETE /api/session/current`를 호출하고 SSE를 종료한다.

`game-platform-api-nest`의 `POST /api/chat/session`이 실제 BFF 예제다. Game 서버의 `CHAT_API_URL`을 이 서버 주소로 설정한다. 브라우저가 접속할 chat 공개 주소는 별도로 설정한다.

Afterroom(`afterroom`)은 같은 네트워크에서 `CHAT_API_URL=http://teddy-chat-api:3044`, Puff Rush(`puff-rush`)는 `CHAT_API_URL=https://chat.lafamila.xyz`를 사용한다. 두 BFF 모두 콘솔에서 해당 서비스의 전체·친구를 켜고, 서로 승인된 친구 계정 두 개로 확인한다. URL 끝에 `/api`를 붙이지 않는다.

친구/메시지의 identity는 auth의 계정 ID다. 기능이 허용된 서비스에서 같은 계정으로 연결하면 같은 친구·대화 목록을 받는다. 기존 game 친구/초대/이모티콘 데이터와 UI는 자동으로 교체하지 않는다.

### Nullable Local ID

공개 계정은 `{id, loginId: string | null, name}`이다. 소셜 전용 계정은 `loginId: null`이며 ID 대신 `name`으로 검색할 수 있다. 이름 표시/친구 요청/대화 목록은 local ID의 유무와 무관하다. 계정 키는 항상 `id`이며 email이나 표시 이름으로 대체하지 않는다.

Auth의 `https://lafamila.xyz/claims/local_login_id`가 있으면 문자열 또는 명시 `null`을 사용한다. 외부 토큰 교환에서 이 claim이 없을 때만 legacy `preferred_username`을 사용한다. 명시 claim이 잘못된 타입/빈 문자열이면 401이다. 새 토큰의 `preferred_username = loginId ?? email`은 표시용이므로 local ID로 저장하지 않는다. Game BFF bridge는 이미 nullable ID를 허용하며 공통 fetch 클라이언트도 값을 그대로 전달한다.

## REST API

아래 경로는 `/api` 기준이다. `/health`와 `/session/exchange`를 제외한 아래 API는 외부 서비스의 Chat Bearer 세션 또는 내장 웹 세션을 검증한다. 외부 서비스에는 기능별 정책도 적용한다. 관리 API는 최고 관리자 웹 세션, 서비스 웹훅은 별도 서명이 필요하다.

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
| GET | `/events` | SSE, 외부 클라이언트는 Authorization header 필요 |
| POST | `/extension-events` | `{recipientAccountId, type, payload}` |

메시지는 수락한 친구 사이에서만 주고받는다. `clientMessageId`는 송신 계정 기준 멱등 키다. 같은 키와 내용으로 재시도하면 기존 메시지를 반환하고, 다른 내용/상대방으로 재사용하면 409다. `body` 최대 4,000자, extension payload 최대 16KiB, 페이지 최대 100개다. 대화 목록과 메시지 이력의 선택 필드 `peerRead: {messageId, sequence}`로 재접속 후에도 상대방의 마지막 읽음 표시를 복원한다.

### 내장 웹 전용

페이지를 열면 먼저 세션 쿠키로 `GET /api/web/me`를 호출해 현재 계정과 `csrfToken`을 받는다. 이 값은 페이지 메모리에만 보관한다. 이후 **모든 웹 API 조회·변경 요청**에 `X-CSRF-Token` 헤더를 보낸다. `/api/web/me` 재조회와 `POST /api/web/logout`도 포함한다. SSE(`GET /api/events`)는 최초 연결과 재연결 모두 같은 헤더를 보낼 수 있도록 `fetch`로 연다. 토큰을 URL에 넣지 않는다.

다른 탭에서 세션이 바뀌었거나 만료된 것을 감지하면 SSE를 종료하고 이전 화면을 비운 뒤 `/login?expired=1`로 이동한다. 자동 로그인이나 계정 전환 없이 사용자가 Chat을 다시 열거나 다른 계정으로 로그인하기를 선택한다. 이 규칙은 내장 웹 세션에만 적용하며 외부 서비스의 Bearer 교환과 REST·SSE 인증은 그대로다.

다음 경로는 최고 관리자 웹 세션에서만 사용한다.

| Method | Path | 동작 |
| --- | --- | --- |
| GET | `/api/admin/services` | 목록·정책 조회. 동기화 실패 시 마지막 목록과 `stale` 확인 |
| POST | `/api/admin/services/sync` | OhAuth 목록 직접 갱신 |
| PATCH | `/api/admin/services/:id` | 서비스 UUID에 `revision`과 `enabled`, `friends`, `messages`, `presence`, `extensions` 전체 전달. 409면 다시 조회 |
| GET | `/api/admin/audit?limit=50` | 기능 설정 변경 이력 |

## Realtime And Privacy

SSE는 `event: <type>`과 JSON `data: {type, occurredAt, data}` 형식이다. `ready`에는 세션 만료 시간이 있고, 접속 상태를 허용한 서비스에만 `connectionId`와 heartbeat 간격이 포함된다. 이벤트는 서버가 현재 허용된 메시지·친구 요청·읽음·presence 변경과 `extension.event`만 전달한다. 실제 이벤트 이름과 필드 사용 예제는 [공통 클라이언트](examples/README.md)를 따른다.

- Online은 접속 상태가 허용된 서비스의 살아 있는 SSE 연결을 기준으로 한다. 한 서비스에서 로그아웃해도 다른 유효 연결이 살아 있으면 online이다.
- Away는 표시 상태이며 연결을 끊지 않는다. Invisible은 상대방에게 offline과 빈 서비스 목록으로만 보인다.
- 차단하면 친구 관계와 pending 요청을 해제하고 메시지·접속 상태 접근도 차단한다.
- Extension은 두 친구가 **같은 서비스에서 visible 상태**일 때만 보내고, 상대방의 **그 서비스 연결에만** 전달한다. 게임 초대 수락/게임 시작 권한은 게임 서버가 다시 검사한다.
- Redis pub/sub 알림은 재생되지 않는다. 재연결 때 friends/requests/conversations를 다시 읽고, 최신 message 페이지부터 마지막으로 본 메시지까지 조회·중복 제거한다.
- Redis 연결이 끊어지면 SSE를 닫아 클라이언트가 재인증·재조회하도록 한다. 모바일이 suspend되거나 서버가 종료되면 TTL 이후 offline이 된다.
- Chat session은 원본 token의 만료를 따르며 auth token을 매 요청마다 introspection하지 않는다. 서비스 로그아웃 시 chat session 폐기를 호출한다. 폐기 요청이 실패하면 원래 짧은 만료 시간이 상한이다.

## 검증

```bash
# 배포 검증기와 모의 배포 테스트 (build/DB/Redis/Docker 불필요):
node --test test/deploy-env.test.mjs test/deployment-script.test.mjs
npm run build
npm test
# 별도로 만든 폐기 가능한 테스트 DB만 지정한다.
CHAT_INTEGRATION_TESTS=1 \
TEST_DATABASE_URL=postgres://postgres:postgres@localhost:5432/chat_test_isolated \
TEST_REDIS_URL=redis://localhost:6379 npm test
# Redis 없이 identity와 DDL upgrade만 검증 (build 이후):
CHAT_INTEGRATION_TESTS=1 \
TEST_DATABASE_URL=postgres://postgres:postgres@localhost:5432/chat_test_isolated \
node --test test/identity-database.test.mjs
```

Integration test는 지정한 테스트 DB의 chat 테이블을 초기화한다. Redis는 테스트 전용 임의 namespace만 사용하며 shared DB를 flush하지 않는다. JWT 검증, 계정 범위, 친구 요청/차단, 메시지 멱등성·pagination·읽음, 여러 서비스 presence, invisible, 전용 이벤트 격리 및 Redis 장애 복구를 검증한다.

Identity 전용 테스트는 임의 schema만 생성/정리한다. 신규 nullable DDL, legacy NOT NULL/`''` upgrade 반복 실행과 데이터 보존, 복수 null cache 계정, email alias 비충돌, 실제 ID unique 및 이름 검색/친구/대화 응답을 검증한다. 기본 테스트는 새 claim 우선순위, legacy token, 잘못된 claim 거부 및 nullable client 응답을 검증한다. 정적 검사는 `npx tsc --noEmit --incremental false`과 `git diff --check`로 실행한다(lint script 없음).

## 배포

운영 웹과 콘솔은 `https://chat.lafamila.xyz` 하나로 제공한다. [운영 배포 가이드](docs/deployment.md)의 순서에 따라 [OhAuth 신청서](deploy/chat-onboarding.json)와 [운영 환경 예시](deploy/chat.env.example)를 사용한다. 로컬 `.env.example`을 운영에 사용하거나 root compose에 앱을 추가하지 않는다.

1. [신청 전 필수 확인](docs/deployment.md#신청-전-필수-확인): OhAuth 마이그레이션 → `PERMISSION_WEBHOOKS_ENABLED=true` 적용 → OhAuth에서 웹훅 DNS 확인. 사설 IP로 해석되면 `PERMISSION_WEBHOOK_TRUSTED_INTERNAL_ORIGINS`에 정확히 `https://chat.lafamila.xyz`를 등록한다.
2. 기존 등록은 `/service`의 **Update existing request**에서 이전 신청 ID와 최초 수정용 `requestSecret`을 별도 입력한다. JSON에는 비밀값을 넣지 않는다. `service.read`는 관리자 직접 편집이 아니라 신청·승인으로 부여한다.
3. 승인 후 [승인값 매핑](docs/deployment.md#승인값-매핑)에 따라 Chat 환경변수를 채우고 배포한다. HTTPS 공개 후 실제 웹훅 전송을 확인한다.

Nullable ID 이관이 아직 남았다면 새 local ID claim 발행 전 Chat DB를 백업하고 nullable 호환 버전을 먼저 적용한다. 기존 startup migration이 `login_id`의 NOT NULL을 해제하고 정확히 `''`만 NULL로 정규화한다. 기존 unique index는 유지되며 여러 NULL은 허용하지만 실제 ID 중복은 거부한다. 계정/관계/메시지/session은 초기화하지 않는다. ALTER의 table lock과 normalization UPDATE를 고려해 배포 창을 잡는다.

기존 email 형태의 cache 값은 실제 ID와 구분할 수 없어 일괄 변경하지 않는다. 해당 계정의 새 토큰 교환 또는 directory 조회가 실제 ID/null로 갱신한다. claim 없는 토큰의 alias 동작은 legacy 호환 범위이므로 Auth rollout 후 소비 서비스의 토큰 갱신도 필요하다. NULL 데이터가 생긴 뒤 NOT NULL 복원/구버전 롤백은 지원하지 않는다. 이 문서의 절차는 배포용이며 개발 테스트로 live DB에 적용하지 않는다.

```bash
bash /volume1/www/_System/deploy-chat-prod.sh --dry-run
# DB 백업과 운영 .env 준비 후:
bash /volume1/www/_System/deploy-chat-prod.sh
```

기본 이미지/컨테이너는 `chat-api-nest:latest`/`teddy-chat-api`, network는 `teddy-infra`, publish는 `127.0.0.1:3044`다. Dry-run은 Docker/Git을 실행하거나 비밀 값을 출력하지 않는다. 실제 배포는 네트워크가 차단된 새 이미지에서 운영 환경변수를 먼저 검증하고, 이전 컨테이너를 보존한 채 교체/health 확인 후 실패 시 컨테이너를 복구한다. DB 변경은 자동으로 되돌리지 않는다.

[개발 규칙](CLAUDE.md), [워크스페이스 연동 안내](../.docs/auth-chat-integration.md), [공통 클라이언트](examples/README.md) 참조.
