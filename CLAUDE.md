# chat-api-nest

OhAuth 계정을 공유하는 서비스들의 친구 관계, 1:1 메시지, 접속 상태 서버다. 같은 서비스가 `https://chat.lafamila.xyz`에서 개인 웹 메신저와 최고 관리자 콘솔을 제공한다.

- **Lifecycle**: DEPLOY
- **Status**: active
- **Port**: 3044
- **Auth**: serviceKey `chat`, OhAuth confidential OIDC `chat-web` + 외부 서비스 access token 교환

Canonical workspace principles: [`../CLAUDE.md`](../CLAUDE.md), DEVELOPMENT PRINCIPLES. 이 문서를 갱신하고 `AGENTS.md`는 포인터로 유지한다. 기능은 계획 → 구현 → 검토 후 Conventional Commit으로 커밋하며 agent co-author를 추가하지 않는다. 다른 레포에 영향을 주는 변경은 orchestrator에 보고하고, 보고할 수 없으면 `../.idea/`에 handoff를 남긴다. 사용자 결정이 필요한 주요 사안은 해당 작업을 멈추고 orchestrator에게 전달한다.

## Auth Contract

- 서비스 BFF가 보관 중인 auth access token을 `POST /api/session/exchange`로 전달한다. 브라우저/앱에는 반환된 짧은 opaque chat token만 전달한다.
- RS256 signature/JWKS, issuer, expiry, `service:<key>` audience, 서명된 service claim의 key 일치와 PostgreSQL의 현재 정책을 검증한다. 임의 accountId 또는 내장 `chat`으로 외부 토큰을 교환하지 않는다.
- auth `sub`가 모든 서비스에서 공유하는 계정 ID다. 외부 교환 토큰은 SHA-256 해시로만 저장하고 source access token보다 오래 유효하지 않다. 내장 웹은 쿠키 해시와 암호화된 토큰을 별도 보관한다.
- `https://lafamila.xyz/claims/local_login_id`가 있으면 실제 local ID인 문자열 또는 `null`을 그대로 identity로 사용한다. `null`은 소셜 전용 계정이며 `preferred_username`/email로 대체하지 않는다. 이 claim이 **없을 때만** 기존 `preferred_username` 검증/사용을 유지한다. 잘못된 명시 claim(빈 문자열, 다른 타입)은 401이다. Auth의 `preferred_username = loginId ?? email`은 표시 문자열이지 새 토큰의 local ID가 아니다.
- Session/profile/검색/친구/차단/대화의 `loginId`는 `string | null`이다. 이름 검색은 `loginId: null`인 directory 계정도 가져오며, 친구 요청 목록은 ID가 없어도 `name`과 명시 `loginId: null`을 유지한다. 계정 연결/인가는 항상 `sub`/account ID 기준이다. Game BFF의 chat bridge는 이미 nullable ID를 허용하며 공통 fetch 클라이언트도 null을 보존한다.
- [OhAuth 신청서](deploy/chat-onboarding.json): `chat` / `communication` / `permissions=[]`. OhAuth 관리 등급 `visitor`를 포함한 모든 로그인 계정은 자기 메신저를 사용한다. 최고 관리자도 다른 계정의 대화를 열람하지 못한다.
- 내장 웹은 `/login` → OhAuth → `/auth/callback` (등록된 로그아웃 후 URI `/login`). confidential `chat-web`, PKCE S256, state·nonce·브라우저 바인딩, scope `openid profile email service.permission`을 검증한다. 운영에서는 HttpOnly·Secure 쿠키를 사용하고 OAuth 토큰은 서버에서 암호화 보관·갱신한다.
- 내장 웹은 최초 `GET /api/web/me`에서 받은 `csrfToken`을 페이지 메모리에만 보관한다. 이후 모든 same-origin 웹 API 조회·변경과 `fetch` 기반 SSE 연결·재연결에 `X-CSRF-Token` 헤더를 보낸다. 다른 탭의 세션 변경이나 만료를 감지하면 스트림을 닫고 이전 UI를 지운 뒤 `/login?expired=1`로 이동한다. 자동 로그인하거나 새 계정으로 조용히 전환하지 않는다. 외부 서비스의 Bearer 교환에는 이 헤더가 필요 없다.
- `requireSuperadminOtp=true`인 클라이언트에서만 OhAuth 전역 최고 관리자에게 OTP를 요구한다. 같은 계정·브라우저의 실제 검증 후 900초 미만만 재사용한다. 서비스 등급, 로그인 시각, refresh로 대신하지 않는다. 관리자 요청은 전역 권한과 OTP 증명을 OhAuth userinfo로 재확인한다. 일반 계정은 관리 API에서 403, 외부 Bearer 세션은 관리자 인증 수단이 아니다.
- 웹은 단일 `chat-directory` credential에 `account.search`와 `service.read`가 모두 필요하다. 교환 전용 설치에서만 두 credential 값을 모두 생략해 이미 접속한 계정으로 검색을 제한할 수 있다.
- 클라이언트 secret/서비스 credential/OAuth refresh token은 클라이언트에 노출하지 않는다. 기존 game 친구 DB는 자동 이전하지 않는다.

## Ownership And Storage

- PostgreSQL 별도 DB `teddy_chat`: profiles, hashed sessions, friend requests, friendships, blocks, messages, read markers, 웹 세션, 서비스 정책·이력, 목록 동기화 및 웹훅 수신 기록.
- `chat_accounts.login_id`는 nullable이다. 기존 unique index는 실제 local ID의 중복을 막고 PostgreSQL 기본 동작으로 여러 `NULL`을 허용한다. 빈 문자열이나 email 표시 alias를 새 ID로 저장하지 않는다. 단, claim이 없는 legacy 토큰의 `preferred_username` 동작은 호환성을 위해 유지한다.
- Schema 변경은 `DatabaseService.migrate()`의 기존 startup DDL 패턴을 따른다. 새 테이블은 nullable로 생성하고, 기존 테이블은 `ALTER COLUMN login_id DROP NOT NULL` 후 정확히 `''`인 legacy sentinel만 `NULL`로 바꾼다. 테이블/인덱스 재생성이나 관계/session/message 초기화는 하지 않는다. 기존 email 형태의 값은 실제 local ID일 수도 있으므로 일괄 삭제하지 않고, 해당 계정의 새 claim 또는 directory 결과로 갱신한다.
- Redis namespace: presence TTL, distributed pub/sub, rate limits, 단기 웹 로그인 트랜잭션. Root compose에는 앱을 추가하지 않는다.
- `src/auth/`: token exchange/session guard. `src/social/`: friendship/directory. `src/messages/`: durable DMs/read state/extensions. `src/realtime/`: presence, SSE, Redis recovery.
- `src/web/`와 `public/chat/`: 내장 메신저·관리 콘솔. `src/policy/`: 서비스별 기능, 관리자 목록 갱신·감사 이력, 서명된 웹훅. OhAuth는 서비스 등록과 상태의 원본, Chat DB는 기능 설정의 원본이다.
- 기존 `AUTH_ALLOWED_SERVICE_KEYS`는 최초 DB 초기화 때만 이관한다(`chat` 제외, 빈 목록도 완료). 신규 서비스는 OFF. 내장 웹은 외부 설정과 분리한다. 전체 OFF → 전 기능 OFF, 친구 OFF → 메시지·접속 상태·전용 이벤트 OFF, 접속 상태 OFF → 전용 이벤트 OFF. 메시지와 전용 이벤트는 별개다. 변경 시 해당 서비스 SSE만 닫고, 전체 차단 시 해당 서비스 세션만 폐기한다. 데이터는 유지한다.
- 관계 변경·차단·메시지 인가는 account pair transaction lock을 공유한다. 읽기와 realtime 전달에도 block/privacy 검증을 유지한다.
- 일반 DM은 계정 전체에 전달된다. 서비스 전용 extension은 친구이며 양쪽이 같은 서비스에서 visible online/away일 때만 허용하고 해당 서비스의 연결에만 전달한다. 게임 초대 수락 등 도메인 인가는 게임 서버가 담당한다.
- `online`/`away`/`invisible` preference는 계정별 영속 상태다. 실제 online 여부는 살아 있는 연결로 판단한다. Invisible은 offline과 빈 service 목록으로만 보인다.
- Redis pub/sub는 durable delivery가 아니다. SSE 재연결 때 친구·요청·메시지 목록을 재조회한다. DB message sequence cursor와 clientMessageId로 누락/중복을 처리한다.

## Commands And Review

Node 24 권장. `npm ci`, `npm run start:dev`, `npm run build`, `npm test`.

Integration: `CHAT_INTEGRATION_TESTS=1 TEST_DATABASE_URL=postgres://.../chat_test_isolated TEST_REDIS_URL=redis://localhost:6379 npm test`. 테스트 DB는 폐기 가능한 전용 DB여야 한다. 기존 사용자 DB에 테스트를 실행하거나 Redis FLUSHDB를 실행하지 않는다.

Identity/DDL만 검증할 때는 build 후 `CHAT_INTEGRATION_TESTS=1 TEST_DATABASE_URL=postgres://.../chat_test_isolated node --test test/identity-database.test.mjs`를 사용한다. Redis 없이 임의 전용 schema를 만들고 종료 시 그 schema만 정리한다. 새 schema/legacy NOT NULL upgrade의 반복 실행, 빈 ID 정규화와 기존 데이터 보존, 복수 null ID, email alias 충돌 방지, 실제 local ID unique, directory 이름 검색과 social 응답을 검증한다. 기본 suite는 서명된 JWT의 새 claim/legacy/malformed 경로 및 nullable client/session/응답 회귀를 포함한다. 별도 lint script는 없으며 `tsc --noEmit --incremental false`과 `git diff --check`로 정적 검사를 보완한다.

기존 nullable ID 이관 순서: chat 전용 DB 백업 → 이 버전의 startup DDL 적용/nullable 확인 → Auth의 새 claim 발행(별도 담당). ALTER는 table lock을 요청하고 `''` 정규화 UPDATE가 있으므로 배포 창에서 수행한다. startup SQL은 재실행 가능하다. 새 null 계정이 생긴 뒤 NOT NULL로 되돌리거나 이를 전제하는 구버전으로 롤백하지 않는다. 기존 alias 캐시는 재교환/directory 조회 시 바로잡힌다.

검토 기준: build와 기본 테스트, 격리 PostgreSQL/Redis 통합 테스트, issuer/audience/expiry, 친구 인가·차단 경쟁, 메시지 멱등성·cursor/read marker, 복수 서비스 presence·invisible, 서비스 전용 이벤트 격리, 로그아웃/만료/Redis 재연결 복구. 실행 테스트는 로컬 Node로 하고 Docker build는 사용자가 요청했을 때만 진행한다. 테스트 후 직접 시작한 프로세스만 종료한다.

REST/SSE 세부 규격과 환경변수는 [README.md](README.md), 재사용 가능한 fetch 클라이언트는 [examples](examples/README.md)를 따른다.

## Production Deployment

- [운영 가이드](docs/deployment.md), [운영 템플릿](deploy/chat.env.example), [로컬 예시](.env.example)를 함께 유지한다. 신규·변경 신청 전 OhAuth 마이그레이션 → `PERMISSION_WEBHOOKS_ENABLED=true` 적용 → OhAuth에서 웹훅 DNS 확인 순서를 지킨다. 사설 IP로 해석될 때는 `PERMISSION_WEBHOOK_TRUSTED_INTERNAL_ORIGINS`에 `https://chat.lafamila.xyz` origin만 정확히 추가한다.
- 기존 `chat`은 `/service`의 **Update existing request**에서 이전 신청 ID와 최초 수정용 `requestSecret`을 별도 입력해 승인된 설정·데이터를 보존한다. JSON에는 비밀값을 넣지 않고 수정용 비밀값은 런타임에서도 쓰지 않는다. `service.read`는 신청·승인이 필요하며 관리자 직접 편집으로 대체할 수 없다. 모달의 범용 키는 [승인값 매핑](docs/deployment.md#승인값-매핑)을 따른다.
- 웹은 `CHAT_PUBLIC_URL`(운영 `https://chat.lafamila.xyz`, 로컬 `http://localhost:3044`)에서 콜백을 파생한다. `CHAT_OIDC_CLIENT_ID=chat-web`, `CHAT_OIDC_CLIENT_SECRET`, `CHAT_WEB_ENCRYPTION_KEY`(64 hex), 운영 `CHAT_SERVICE_WEBHOOK_SECRET`(32자 이상), `AUTH_SERVICE_KEY=chat`과 `AUTH_SERVICE_KEY_ID`/`AUTH_SERVICE_SECRET`을 설정한다. 기존 교환 전용 설치는 새 웹 키 5개를 모두 생략할 수 있다.
- `AUTH_ISSUER_URL`은 실제 공개 issuer다. 서버 전송용 `AUTH_API_BASE_URL`, `AUTH_JWKS_URL`과 구분한다. `CHAT_ALLOWED_ORIGINS`는 직접 접근하는 외부 브라우저만 등록한다. SSE proxy buffering/cache는 끄고 충분한 read/idle timeout을 둔다.
- HTTPS 공개 후 구독 활성 상태와 실제 전송을 확인한다. `POST /api/webhooks/services`에서 서명·시각·이벤트 ID를 검증하고 멱등하게 목록을 갱신한다. 웹 시작, 관리 화면 진입과 수동 동기화도 같은 목록을 사용한다. 조회 장애 시 마지막 상태를 유지하되, 최신 스냅샷보다 오래되지 않은 서명된 중지·보관 알림은 같은 UUID/키의 외부 서비스만 차단하고 재시도를 요구한다.
- [NAS 런처](scripts/nas/deploy-chat-prod.sh)를 `/volume1/www/_System/deploy-chat-prod.sh`로 배치한다. 기존 `scripts/deploy-prod.sh`가 원격 확인·빌드·교체·복구를 맡는다. `CHAT_DEPLOY_ROOT`는 `chat-api-nest` 체크아웃의 상위 경로다. 기본 `teddy-infra`에서 `teddy-chat-api`를 `127.0.0.1:3044`로 게시한다. 전용 DB role과 Redis `chat:prod` prefix를 쓴다.
- 최종 이미지는 `public/chat`과 `scripts/validate-production-env.mjs`를 포함한다. 검증기는 오프라인에서 잘못된 키 이름만 반환한다. 실제 배포는 network-none 검증 후 교체하며 running과 HTTP `/api/health`의 `ok=true`, `service=chat-api-nest`를 검사한다. 사전에 DB 복원 가능성을 확인한다. 실패 시 자동 복구 범위는 컨테이너뿐이다.
- 배포 회귀는 `node --test test/deploy-env.test.mjs test/deployment-script.test.mjs`와 `bash -n scripts/nas/deploy-chat-prod.sh`로 확인한다. DB·Redis·Docker 없이 실행한다.

## Build Artifact Retention

워크스페이스 루트 [CLAUDE.md 원칙 25](../CLAUDE.md)와 로컬 [.build-artifacts.json](./.build-artifacts.json)을 빌드 산출물 목록의 canonical 기준으로 삼는다. 공용 `$build-artifacts list|build|clean`을 사용하며 기본 동작은 `list`이고, 파일 수정 시각만으로 빌드 성공을 추정하지 않는다.

직전 성공 빌드는 다음 빌드와 산출물 검증이 모두 성공할 때까지 보존하고, 성공 후 같은 그룹에서 대체된 직전 산출물만 삭제한다. 실패하면 직전 성공본을 복구하며 플랫폼·아키텍처·dev/prod·flavor·배포 형식은 서로 보존한다. 소스·assets·DB·사용자 데이터·비밀·dependencies·cache와 실행 중인 runtime 또는 설치된 앱 복사본은 정리 대상이 아니다.
