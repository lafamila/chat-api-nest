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
- `https://lafamila.xyz/claims/local_login_id`가 있으면 실제 local ID인 문자열 또는 `null`을 그대로 identity로 사용한다. `null`은 소셜 전용 계정이며 `preferred_username`/email로 대체하지 않는다. 이 claim이 **없을 때만** 기존 `preferred_username` 검증/사용을 유지한다. 잘못된 명시 claim(빈 문자열, 다른 타입)은 401이다. Auth의 `preferred_username = loginId ?? email`은 표시 문자열이지 새 토큰의 local ID가 아니다.
- Session/profile/검색/친구/차단/대화의 `loginId`는 `string | null`이다. 이름 검색은 `loginId: null`인 directory 계정도 가져오며, 친구 요청 목록은 ID가 없어도 `name`과 명시 `loginId: null`을 유지한다. 계정 연결/인가는 항상 `sub`/account ID 기준이다. Game BFF의 chat bridge는 이미 nullable ID를 허용하며 공통 fetch 클라이언트도 null을 보존한다.
- Chat 자체 OIDC callback/login page는 필요 없다. 이용 서비스의 OIDC 로그인·refresh·access-denied 정책을 그대로 사용한다. Chat은 유효한 허용 서비스의 `visitor`를 포함한 로그인 계정에 열려 있다.
- Chat의 별도 `chat` 서비스 등록은 전역 계정 검색용 backend credential(`account.search`)을 발급받기 위한 것이다. baseline `visitor`/`superadmin` 정의는 auth가 관리한다. Credential이 없으면 이미 chat에 접속한 계정만 조회한다.
- 클라이언트 secret/서비스 credential/OAuth refresh token은 클라이언트에 노출하지 않는다. 기존 game 친구 DB는 자동 이전하지 않는다.

## Ownership And Storage

- PostgreSQL 별도 DB `teddy_chat`: profiles, hashed sessions, friend requests, friendships, blocks, messages, read markers.
- `chat_accounts.login_id`는 nullable이다. 기존 unique index는 실제 local ID의 중복을 막고 PostgreSQL 기본 동작으로 여러 `NULL`을 허용한다. 빈 문자열이나 email 표시 alias를 새 ID로 저장하지 않는다. 단, claim이 없는 legacy 토큰의 `preferred_username` 동작은 호환성을 위해 유지한다.
- Schema 변경은 `DatabaseService.migrate()`의 기존 startup DDL 패턴을 따른다. 새 테이블은 nullable로 생성하고, 기존 테이블은 `ALTER COLUMN login_id DROP NOT NULL` 후 정확히 `''`인 legacy sentinel만 `NULL`로 바꾼다. 테이블/인덱스 재생성이나 관계/session/message 초기화는 하지 않는다. 기존 email 형태의 값은 실제 local ID일 수도 있으므로 일괄 삭제하지 않고, 해당 계정의 새 claim 또는 directory 결과로 갱신한다.
- Redis namespace: presence TTL, distributed pub/sub, rate limits. Root compose에는 앱을 추가하지 않는다.
- `src/auth/`: token exchange/session guard. `src/social/`: friendship/directory. `src/messages/`: durable DMs/read state/extensions. `src/realtime/`: presence, SSE, Redis recovery.
- 관계 변경·차단·메시지 인가는 account pair transaction lock을 공유한다. 읽기와 realtime 전달에도 block/privacy 검증을 유지한다.
- 일반 DM은 계정 전체에 전달된다. 서비스 전용 extension은 친구이며 양쪽이 같은 서비스에서 visible online/away일 때만 허용하고 해당 서비스의 연결에만 전달한다. 게임 초대 수락 등 도메인 인가는 게임 서버가 담당한다.
- `online`/`away`/`invisible` preference는 계정별 영속 상태다. 실제 online 여부는 살아 있는 연결로 판단한다. Invisible은 offline과 빈 service 목록으로만 보인다.
- Redis pub/sub는 durable delivery가 아니다. SSE 재연결 때 친구·요청·메시지 목록을 재조회한다. DB message sequence cursor와 clientMessageId로 누락/중복을 처리한다.

## Commands And Review

Node 24 권장. `npm ci`, `npm run start:dev`, `npm run build`, `npm test`.

Integration: `CHAT_INTEGRATION_TESTS=1 TEST_DATABASE_URL=postgres://.../chat_test_isolated TEST_REDIS_URL=redis://localhost:6379 npm test`. 테스트 DB는 폐기 가능한 전용 DB여야 한다. 기존 사용자 DB에 테스트를 실행하거나 Redis FLUSHDB를 실행하지 않는다.

Identity/DDL만 검증할 때는 build 후 `CHAT_INTEGRATION_TESTS=1 TEST_DATABASE_URL=postgres://.../chat_test_isolated node --test test/identity-database.test.mjs`를 사용한다. Redis 없이 임의 전용 schema를 만들고 종료 시 그 schema만 정리한다. 새 schema/legacy NOT NULL upgrade의 반복 실행, 빈 ID 정규화와 기존 데이터 보존, 복수 null ID, email alias 충돌 방지, 실제 local ID unique, directory 이름 검색과 social 응답을 검증한다. 기본 suite는 서명된 JWT의 새 claim/legacy/malformed 경로 및 nullable client/session/응답 회귀를 포함한다. 별도 lint script는 없으며 `tsc --noEmit`과 `git diff --check`로 정적 검사를 보완한다.

배포 순서: chat 전용 DB 백업 → 이 버전의 startup DDL 적용/nullable 확인 → Auth의 새 claim 발행(별도 담당). ALTER는 table lock을 요청하고 `''` 정규화 UPDATE가 있으므로 배포 창에서 수행한다. startup SQL은 재실행 가능하다. 새 null 계정이 생긴 뒤 NOT NULL로 되돌리거나 이를 전제하는 구버전으로 롤백하지 않는다. 기존 alias 캐시는 재교환/directory 조회 시 바로잡힌다. 새 환경변수는 없다. 이번 호환성 작업은 다른 repo나 live DB를 변경하지 않는다.

검토 기준: build와 기본 테스트, 격리 PostgreSQL/Redis 통합 테스트, issuer/audience/expiry, 친구 인가·차단 경쟁, 메시지 멱등성·cursor/read marker, 복수 서비스 presence·invisible, 서비스 전용 이벤트 격리, 로그아웃/만료/Redis 재연결 복구. 실행 테스트는 로컬 Node로 하고 Docker build는 사용자가 요청했을 때만 진행한다. 테스트 후 직접 시작한 프로세스만 종료한다.

REST/SSE 세부 규격과 환경변수는 [README.md](README.md), 재사용 가능한 fetch 클라이언트는 [examples](examples/README.md)를 따른다.

## Production Deployment

- 운영 절차와 전체 `.env` 형태는 [docs/deployment.md](docs/deployment.md)를 따른다. `.env.example`은 `NODE_ENV=development`인 로컬 템플릿이다. 비밀을 읽거나 커밋하지 않고 별도 deployed-env 파일을 만들지 않는다. 이번 배포 자산은 기존 환경 키만 사용한다.
- NAS 기본 repo는 `/volume1/www/_System/chat-api-nest`. `CHAT_DEPLOY_ROOT`의 기본값은 상위 디렉터리 `/volume1/www/_System`이며 스크립트가 `/chat-api-nest`를 붙인다. Repo clone의 `scripts/deploy-prod.sh`가 기본 실행 경로이며 workspace wrapper가 있으면 같은 repo 스크립트를 호출한다. `bash scripts/deploy-prod.sh --dry-run`은 Docker/Git을 실행하지 않고 secret 값을 출력하지 않는다. 실제 배포/DB 작업/DNS 변경은 운영자가 수행한다.
- 기본 network는 `teddy-infra`, 이미지 `chat-api-nest:latest`, 컨테이너 `teddy-chat-api`, publish `127.0.0.1:3044`. 컨테이너는 `NODE_ENV=production`, `PORT=3044`, `HOST=0.0.0.0`을 강제한다. DB는 `teddy-postgres:5432/teddy_chat`와 전용 비관리자 role(예: `chat_app`), Redis는 현재 인증 없는 내부 `teddy-redis:6379/0`와 `chat:prod` prefix를 사용한다.
- `scripts/validate-production-env.mjs`는 순수 `validateProductionEnv(input)`에서 잘못된 **키 이름 배열만** 반환한다. CLI는 process env만 읽으며 성공 시 무출력/0, 실패 시 키 이름만 stderr/1이다. 파일·네트워크·DNS·DB·Redis/Auth에 접속하지 않는다. Runtime 이미지에는 이 validator 파일만 추가로 복사한다. 배포는 새 이미지의 network-none preflight를 통과한 뒤 `.State.Running=true`와 호스트 HTTP health JSON의 `ok=true`, `service=chat-api-nest`를 확인한다. `.State.Health.Status`를 배포 gate로 검사하지 않는다.
- 검증기는 loopback/샘플 자격증명/공유 DB를 거부한다. Auth issuer는 실제 token issuer와 동일한 공개 HTTPS이며 내부 JWKS 전송 주소와 구분한다. 기본값은 공개 `https://auth.lafamila.xyz`, 내부 JWKS `http://auth-api-nest:3032/oauth/jwks`. HTTP는 운영자 소유의 신뢰된 내부 network만 허용한다. 오프라인 검사만으로 DNS·권한·신뢰·실제 issuer를 증명하지 않는다.
- Chat은 OIDC client/secret이 필요 없다. Directory는 `https://auth.lafamila.xyz/login` 또는 `/`의 root superadmin 로그인·OTP 후 `/service`의 `chat`/category `communication`/`permissions=[]`/`oidcClients=[]`/`chat-directory` scope `account.search` 요청·승인으로 발급받는다. 원문 ID/secret은 서버 env에만 보관한다. ID+secret 둘 다 비어 있는 fallback은 허용하고 partial/sample 설정은 배포 전에 거부한다.
- 배포 전에 운영자가 chat DB 백업과 복구 가능성을 확인한다. 이전 컨테이너는 교체 검증까지 보존하고 실패 시 복구하지만 **DB DDL은 rollback하지 않는다**. 기존 nullable ID migration과 구버전 호환 제한을 유지한다. 공개 도메인은 미확정이며 `chat.lafamila.xyz`는 예시일 뿐이다. HTTPS reverse proxy는 SSE buffering/cache를 끄고 충분한 read/idle timeout을 설정한다.
- Validator 회귀 검증: `node --test test/deploy-env.test.mjs` (build/DB/Redis 불필요), 정적 구문 검사: `node --check scripts/validate-production-env.mjs`. 배포 셸 테스트와 전체 빌드/테스트는 담당 orchestrator가 별도로 검증한다.

## Build Artifact Retention

워크스페이스 루트 [CLAUDE.md 원칙 25](../CLAUDE.md)와 로컬 [.build-artifacts.json](./.build-artifacts.json)을 빌드 산출물 목록의 canonical 기준으로 삼는다. 공용 `$build-artifacts list|build|clean`을 사용하며 기본 동작은 `list`이고, 파일 수정 시각만으로 빌드 성공을 추정하지 않는다.

직전 성공 빌드는 다음 빌드와 산출물 검증이 모두 성공할 때까지 보존하고, 성공 후 같은 그룹에서 대체된 직전 산출물만 삭제한다. 실패하면 직전 성공본을 복구하며 플랫폼·아키텍처·dev/prod·flavor·배포 형식은 서로 보존한다. 소스·assets·DB·사용자 데이터·비밀·dependencies·cache와 실행 중인 runtime 또는 설치된 앱 복사본은 정리 대상이 아니다.
