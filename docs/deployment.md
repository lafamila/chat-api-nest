# 운영 배포

이 문서는 NAS 운영자가 실행하는 절차다. 문서와 스크립트를 추가하는 것만으로 실제 배포, DNS 변경, Auth 등록, DB 생성/변경을 수행하지 않는다. Root compose는 공유 인프라 전용이며 chat 앱을 추가하지 않는다.

## 기본 구성

| 항목 | 기본값 / 계약 |
| --- | --- |
| 웹·관리 콘솔·API | `https://chat.lafamila.xyz` 한 서비스 |
| NAS 저장소 | `/volume1/www/_System/chat-api-nest` |
| NAS 중앙 실행본 | `/volume1/www/_System/deploy-chat-prod.sh` |
| 공유 Docker network | `teddy-infra` |
| PostgreSQL | `teddy-postgres:5432`, chat 전용 DB `teddy_chat` |
| DB role | `chat_app` 등 chat 전용 로그인 role. superuser/root/admin/postgres 계정 금지 |
| Redis | `redis://teddy-redis:6379/0`, production prefix `chat:prod` |
| 공개 Auth issuer / API | `https://auth.lafamila.xyz` |
| 내부 JWKS | `http://auth-api-nest:3032/oauth/jwks` |
| 이미지 / 컨테이너 | `chat-api-nest:latest` / `teddy-chat-api` |
| 호스트 바인딩 | `127.0.0.1:3044` → container `3044` |
| 컨테이너 환경 | `NODE_ENV=production`, `PORT=3044`, `HOST=0.0.0.0` |
| Health | `/api/health` → JSON `{ "ok": true, "service": "chat-api-nest" }` |

`teddy-chat-api`는 기존 README의 컨테이너 이름과 같다. 이미 다른 이름으로 운영 중이라면 기존 이름을 `CHAT_API_CONTAINER`로 지정한다. 새 이름의 병렬 컨테이너를 만드는 방식으로 전환하지 않는다. 공유 PostgreSQL과 Redis는 운영자가 먼저 준비하고 동일 network에서 접근할 수 있어야 한다. DB role은 `teddy_chat`의 startup DDL을 수행할 테이블/schema 소유 권한만 가지며, 다른 서비스 DB나 인프라 관리 권한을 주지 않는다. 실제 DB role 권한과 network/DNS 도달성은 오프라인 검증기가 확인하지 못하므로 운영자가 별도로 확인한다.

공유 Redis의 root compose 기본 설정에는 인증이 없으며, host `6379` publish도 있으므로 Docker network만으로 외부 접근이 자동 차단된다고 가정하면 안 된다. 위 비밀번호 없는 URL은 해당 구성을 사용할 때의 접속 형태이며, 운영자는 NAS 방화벽·포트 바인딩 등으로 Redis와 DB의 외부 접근을 차단해야 한다. Redis ACL/TLS를 별도로 구성했다면 발급된 실제 자격증명과 `rediss://` 등을 사용한다. 다른 서비스나 개발 환경과 prefix를 공유하지 않는다.

### 신규 DB 준비

운영자가 PostgreSQL 관리자용 **대화형 psql 세션**에서, role/DB가 아직 없는 신규 설치에만 다음을 수행한다. 비밀번호를 SQL 리터럴·CLI 인자·셸 history에 기록하지 않고 `\password`의 비공개 prompt로 설정한다.

Root compose 기본 PostgreSQL을 사용한다면 NAS에서 `docker exec -it teddy-postgres psql -U postgres -d postgres`로 관리자 세션에 들어간다. 이 관리자 자격을 애플리케이션 `.env`에 넣지는 않는다.

```psql
CREATE ROLE chat_app LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION;
\password chat_app
CREATE DATABASE teddy_chat OWNER chat_app;
```

같은 원문 비밀번호를 URL-encode하여 운영 `.env`의 `DATABASE_URL`에만 넣는다. 공백·`<`/`>`·구두점을 포함한 실제 passphrase도 올바르게 인코딩하면 사용할 수 있다. 이미 `teddy_chat`이나 `chat_app`이 존재하면 위 생성문을 반복하거나 **drop/recreate하지 않는다**. 기존 DB owner, schema/table 소유권, role의 superuser/생성 권한 및 chat 전용 데이터 여부를 먼저 검토하고 백업한다. DB owner 변경만으로 기존 table 소유권이 자동 이전되지 않으므로 필요한 최소 권한 전환은 DBA가 별도로 검토한다.

## OhAuth 등록과 승인

### 신청 전 필수 확인

신규·변경 신청 모두 아래 순서로 **OhAuth 환경부터** 준비한다. 기존 nullable ID 이관은 아래 [DB 변경 및 복구 한계](#db-변경-및-복구-한계)를 참고한다.

1. OhAuth의 선행 마이그레이션(`AddPermissionWebhooks20260922000000` 포함)에 이어 `AddSuperadminOtp20261230000000`, `AddServiceCatalogWebhookEvents20261230000001` 적용을 확인한다. `requireSuperadminOtp`, `service.read`, 서비스 변경 이벤트를 지원하는 버전이 필요하다.
2. OhAuth 서버에 전역 `PERMISSION_WEBHOOKS_ENABLED=true`를 적용하고 실행 중인 설정을 확인한다. Chat 환경변수가 아니며 다른 구독에도 영향을 준다.
3. **OhAuth 실행 환경에서** `chat.lafamila.xyz`의 DNS 응답을 확인한다. 신뢰하는 사설 IP로 해석되면 OhAuth의 `PERMISSION_WEBHOOK_TRUSTED_INTERNAL_ORIGINS`에 기존 항목을 유지하면서 정확한 origin `https://chat.lafamila.xyz`를 추가해 반영한다. 경로·끝 슬래시·와일드카드는 넣지 않는다. 공인 IP로만 해석되면 이 예외는 필요 없다.

신청서 제출만으로 DNS 검사를 통과한 것은 아니다. **관리자 승인 시** OhAuth가 웹훅 대상 주소를 해석한다. 웹훅이 꺼져 있거나 DNS 조회에 실패하거나 허용되지 않은 주소라면 승인이 거부된다. 실제 HTTPS 전송은 Chat 배포와 프록시 설정 후 별도로 검증한다.

### 신규 및 변경 신청

1. 전역 최고 관리자가 [OhAuth 로그인](https://auth.lafamila.xyz/login)에서 OTP 인증 후 [서비스 신청](https://auth.lafamila.xyz/service)을 연다. 신규 등록에는 [chat-onboarding.json](../deploy/chat-onboarding.json)을 가져온다. 신청자 정보는 현재 계정으로 대체된다. 이 파일 자체는 등록이나 승인 결과가 아니다.
2. 이미 `chat`이 있으면 신규 신청 대신 `/service`의 **Update existing request**를 선택한다. **Previous request ID**에는 기존 신청 ID를, **Request-update-only secret**에는 최초 발급한 `requestSecret`을 넣는다. 가져오기 전 기존 승인 사양과 비교해 이름·분류·콜백/로그아웃 URI·scope·TTL을 확인한다. 이전 클라이언트·credential을 다시 제출하면 비밀값이 재발급되므로 변경할 항목만 넣는다. 기존 service webhook이 있으면 이벤트 목록과 수신 주소가 교체되는 점에 유의한다. 신청 JSON에는 어떤 비밀값도 넣지 않는다. 수정용 비밀값은 Chat 환경변수·로그에도 넣지 않는다. 분실 시 임의로 DB를 수정하거나 서비스를 삭제·재생성하지 않는다.
3. [OhAuth 루트 콘솔](https://auth.lafamila.xyz/)에서 관리자가 아래 항목을 검토하고 승인한다. 기존 confidential 클라이언트를 포함해 재승인하면 새 secret이 발급될 수 있으므로 전환 시점을 맞춘다. 승인·회전 때 한 번 표시되는 원문만 해당 서버에 보관한다. 잃어버리면 재조회가 아니라 회전이 필요하다.

| 승인 항목 | 확인할 값 |
| --- | --- |
| 서비스 | `chat`, `communication`, `permissions=[]`. `visitor`와 `superadmin`은 OhAuth가 관리 |
| 클라이언트 | `chat-web`, confidential, `requirePkce=true` (S256), `requireSuperadminOtp=true`, `openid profile email service.permission` |
| URI | 콜백 `https://chat.lafamila.xyz/auth/callback`, 로그아웃 후 `https://chat.lafamila.xyz/login` |
| 서버 credential | `chat-directory` 하나에 계정 검색 `account.search`와 목록 조회 `service.read` |
| `permissionWebhook` | `https://chat.lafamila.xyz/api/webhooks/services`, `signingSecretSource=generated`, `service.created`, `service.updated`, `service.disabled`, `service.archived` |

`service.read`는 **신규 또는 변경 신청을 통해 승인**받는다. 관리자가 기존 credential의 scope를 직접 편집하는 것으로는 승인된 권한을 대신할 수 없다. 기존 `account.search` 전용 키에 새 scope가 자동 추가되지 않는다. 기존 키를 유지하며 전환해야 하면 변경 신청에서 두 scope를 가진 대체 credential(예: `chat-catalog`)을 추가 발급받는다. Chat은 두 키를 조합하지 않는다. **새 한 쌍으로 교체**하고 검색·목록 동기화와 다른 사용처를 확인한 후 이전 키를 폐기한다. 승인한 웹훅에도 활성 `service.read` credential이 필요하다.

`visitor`를 포함한 로그인 계정은 자기 친구·대화에 접근한다. 해당 플래그가 켜진 클라이언트의 **OhAuth 전역 최고 관리자**만 OTP를 요구한다. 같은 브라우저·같은 계정에서 실제 OTP 확인 후 900초 미만이면 재입력을 생략할 수 있다. 서비스 등급이나 최근 로그인만으로 대체하지 않고 갱신으로 연장하지 않는다. 최고 관리자는 콘솔부터 시작하되 개인 메신저는 자기 대화만 볼 수 있다. 관리자 암호, OTP 원문·공유키를 Chat에 설정하지 않는다.

### 승인값 매핑

OhAuth의 **One-Time Approval Secrets** 모달은 범용 환경변수 이름을 표시한다. 예시 전체를 붙여 넣지 말고 다음과 같이 **값만** Chat 서버 설정에 옮긴다.

| OhAuth 모달의 예시 키 | Chat 서버 키 |
| --- | --- |
| `OIDC_CLIENT_CHAT_WEB_SECRET` | `CHAT_OIDC_CLIENT_SECRET` |
| `AUTH_SERVICE_CREDENTIAL_CHAT_DIRECTORY_KEY_ID` | `AUTH_SERVICE_KEY_ID` |
| `AUTH_SERVICE_CREDENTIAL_CHAT_DIRECTORY_SECRET` | `AUTH_SERVICE_SECRET` |
| `AUTH_WEBHOOK_SECRET` | `CHAT_SERVICE_WEBHOOK_SECRET` |

대체 credential 이름이 `chat-catalog`라면 모달의 `AUTH_SERVICE_CREDENTIAL_CHAT_CATALOG_KEY_ID`와 `AUTH_SERVICE_CREDENTIAL_CHAT_CATALOG_SECRET`을 같은 Chat 키 두 곳에 넣는다. 기존 generated 웹훅 secret을 재사용하면 모달에 다시 표시되지 않으므로 기존 값을 유지한다. `CHAT_WEB_ENCRYPTION_KEY`는 승인값이 아니라 Chat에서 별도 생성하는 키다.

## 최초 설치와 운영 환경

기존 설치는 clone이나 환경파일 복사를 반복하지 않는다. 신규 설치는 운영자가 제공한 Git URL과 접근 권한을 확인한다. 기존 [배포 원본](../scripts/deploy-prod.sh)은 `chat-api-nest` 체크아웃과 GitHub `lafamila/chat-api-nest.git` 원격(HTTPS 또는 SSH)만 허용한다. 다른 이름이나 주소라면 먼저 배포 계약을 맞춘다. 인증 정보는 SSH key 또는 credential helper로 관리한다.

```bash
cd /volume1/www/_System
git clone --branch main "${GIT_URL:?운영자가 제공한 Git URL 필요}" chat-api-nest
git -C chat-api-nest config --local core.fileMode false
umask 077
cp -n chat-api-nest/deploy/chat.env.example chat-api-nest/.env
chmod 600 chat-api-nest/.env
vi chat-api-nest/.env
```

[운영 템플릿](../deploy/chat.env.example)이 전체 키 목록이다. [로컬 예시](../.env.example)는 개발 전용이다. Docker `--env-file` 형식으로 한 줄에 `KEY=value` 하나만 적는다. 따옴표·인라인 주석·셸 치환을 쓰거나 파일을 source하지 않는다. 실제 값은 서버의 비공개 `.env`나 비밀 저장소에서만 관리하고 Git·이미지·빌드 인수·브라우저·로그에 넣지 않는다.

| 키 | 운영 설정 |
| --- | --- |
| `DATABASE_URL` | `REPLACE_WITH_CHAT_DB_PASSWORD`를 URL 인코딩한 전용 role 비밀번호로 교체 |
| `REDIS_URL`, `REDIS_PREFIX` | 내부 Redis와 독립 `chat:prod` 또는 `chat:prod:<suffix>` |
| `AUTH_ISSUER_URL` | 토큰의 실제 `iss` 그대로. 웹은 경로·끝 슬래시 없는 공개 HTTPS origin |
| `AUTH_API_BASE_URL`, `AUTH_JWKS_URL` | 서버 전송 경로. 공개 HTTPS 또는 신뢰하는 내부망 호스트에만 HTTP 허용. 내부 JWKS 주소를 issuer로 쓰지 않는다 |
| `AUTH_SERVICE_KEY`, `AUTH_SERVICE_KEY_ID`, `AUTH_SERVICE_SECRET` | `chat`, 두 scope가 승인된 credential의 key ID와 원문 secret |
| `CHAT_PUBLIC_URL` | 정확히 `https://chat.lafamila.xyz`. 여기에 `/auth/callback`을 붙이므로 별도 redirect 환경변수 불필요 |
| `CHAT_OIDC_CLIENT_ID`, `CHAT_OIDC_CLIENT_SECRET` | `chat-web`, 승인된 confidential client의 원문 secret |
| `CHAT_WEB_ENCRYPTION_KEY` | 비공개 환경에서 `openssl rand -hex 32`로 한 번 생성한 64자리 hex. 암호화된 세션을 읽을 수 있도록 유지·백업 |
| `CHAT_SERVICE_WEBHOOK_SECRET` | 승인 시 표시되는 별도 `permission_webhook` 서명 secret(32자 이상). 운영 웹 필수 |
| `CHAT_ALLOWED_ORIGINS` | Chat을 직접 호출하는 외부 브라우저만 정확한 HTTPS origin을 쉼표로 구분. 경로·끝 슬래시·wildcard 불가. 내장 웹·BFF·native만 쓰면 비움 |

timeout·TTL·page·rate는 양의 정수다. heartbeat < presence TTL, 기본 페이지 크기 ≤ 최대 크기를 유지한다. **기존 교환 전용 설치**는 새 웹 키 다섯 개(`CHAT_PUBLIC_URL`, 두 OIDC 키, 암호화 키, 웹훅 secret)를 모두 생략할 수 있다. 이 경우 directory ID와 secret도 모두 비우면 기존 Chat 계정만 검색한다. 웹이나 credential 일부만 채우면 운영 검증에 실패한다.

## 배포 전 확인

1. 배포할 변경이 저장소의 배포 대상 브랜치에 반영되어 있는지 확인한다. `.env`/비밀은 업로드 대상 소스와 분리한다.
2. 운영자가 **chat 전용 DB를 백업하고 복구 가능성을 확인**한다. 첫 부팅도 startup DDL을 수행한다. 스크립트는 DB 백업/생성/권한 변경을 자동 수행하지 않는다.
3. **기존 설치의 첫 기동 전** 종전 `AUTH_ALLOWED_SERVICE_KEYS` 중 유지할 서비스만 쉼표로 구분해 남긴다. 내장 `chat`은 제외한다. 첫 DB 초기화에만 기존 기능을 모두 켜서 이관하며 빈 목록도 이관 완료로 기록한다. 새 설치에는 넣지 않는다. 이후 이 값을 제거한다. 재시작해도 다시 읽어 정책을 바꾸지 않으므로 누락한 서비스는 콘솔에서 켠다.
4. 공유 인프라/network, 최소 권한 DB role, 실제 Auth issuer와 승인값을 확인한다. 아래 미리보기로 대상과 포트를 점검한다.

검증기만 실행할 때는 Node 24에서 다음 명령을 사용한다. `.env`의 유효값을 검사하고 네트워크/DNS/DB/Redis/Auth에 접속하지 않는다. 아래 세 값은 배포 스크립트가 Docker에도 강제하는 유효 컨테이너 값이다.

```bash
cd /volume1/www/_System/chat-api-nest
NODE_ENV=production PORT=3044 HOST=0.0.0.0 \
  node --env-file=.env scripts/validate-production-env.mjs
```

성공 시 출력 없이 종료 코드 `0`, 실패 시 **문제가 있는 KEY 이름만** stderr로 출력하고 코드 `1`로 종료한다. URL/secret/전체 환경값은 출력하지 않는다. 오프라인 검사는 URL 형태와 알려진 loopback/private 주소 분류를 검사할 뿐, DNS가 실제로 어디를 가리키는지·내부 호스트의 신뢰성·DB role의 실권한·토큰의 실제 issuer 일치 여부를 증명하지 않는다. Auth 전송 HTTP는 Docker DNS 단일 호스트/내부 suffix 또는 private IP만 허용한다. DB URL query는 접속 계정/DB/호스트 우회를 막기 위해 `sslmode`만 허용한다.

## 중앙 실행본과 재배포

[런처 원본](../scripts/nas/deploy-chat-prod.sh)은 체크아웃의 `scripts/deploy-prod.sh`를 호출한다. 최초 배치 때 아래처럼 중앙 경로에 복사한다. 이미 중앙 파일이 있다면 먼저 운영자 수정 사항을 비교한다. 원본과 복사본 모두 현재 작업 디렉터리와 무관하게 실행된다.

```bash
cd /volume1/www/_System
cp -n chat-api-nest/scripts/nas/deploy-chat-prod.sh ./deploy-chat-prod.sh
bash -n /volume1/www/_System/deploy-chat-prod.sh
bash /volume1/www/_System/deploy-chat-prod.sh --dry-run
```

재배포 때는 기존 체크아웃과 `.env`를 유지한다. 새 런처가 체크아웃에 반영됐다면 `diff -u deploy-chat-prod.sh chat-api-nest/scripts/nas/deploy-chat-prod.sh`로 비교한다. 검토한 변경만 `cp chat-api-nest/scripts/nas/deploy-chat-prod.sh ./deploy-chat-prod.sh`로 반영하고 구문 검사와 미리보기를 반복한다. 단순 앱 업데이트에는 런처 복사가 필요 없다.

`--dry-run`은 파일 존재와 배포 계획만 확인한다. Git·Docker를 실행하거나 비밀 값을 출력하지 않으며 실제 환경 검증이나 연결 확인을 대체하지 않는다. 백업·승인값·중단 시간을 확인한 **운영자만** 실제 배포를 실행한다.

```bash
bash /volume1/www/_System/deploy-chat-prod.sh
```

실제 배포는 clean main과 origin, Docker network를 확인하고 `git pull --ff-only` 후 추적된 HEAD에서 이미지를 빌드한다. 최종 이미지에 `public/chat`과 환경 검증기를 포함한다. 별도 웹 번들·빌드 비밀값은 없다. 새 이미지에서 `--network none`으로 환경 검증을 통과해야 기존 컨테이너 교체를 시작한다. 교체 중 SSE가 끊기므로 클라이언트는 재연결 후 상태를 다시 조회한다.

교체가 검증될 때까지 이전 컨테이너를 보존하고, 새 컨테이너의 `.State.Running=true`와 호스트 HTTP 응답 JSON `{ "ok": true, "service": "chat-api-nest" }`를 확인한다. Dockerfile의 HEALTHCHECK는 별도 liveness 검사이며, 배포 스크립트는 `.State.Health.Status`를 성공 조건으로 검사하지 않는다. 새 컨테이너 시작/HTTP health 실패 시 이전 컨테이너로 복구한다. 이미지만 보고 성공으로 처리하거나 단순 HTTP 200만으로 다른 서비스를 정상 판정하지 않는다.

### 배포 스크립트 설정

이 값은 애플리케이션 `.env`의 새 키가 아니라 배포 명령을 실행하는 셸의 설정이다. 스크립트는 `CHAT_DEPLOY_ROOT`에 `/chat-api-nest`를 붙여 대상 저장소를 결정한다. 현재 작업 디렉터리로 배포 경로를 추측하지 않는다.

| 셸 변수 | 기본값 |
| --- | --- |
| `CHAT_DEPLOY_ROOT` | `/volume1/www/_System` (저장소의 상위 경로) |
| `CHAT_API_ENV_FILE` | `<repo>/.env` |
| `CHAT_DOCKER_NETWORK` | `teddy-infra` |
| `CHAT_HOST_PORT` | `3044`; `127.0.0.1`에만 publish |
| `CHAT_API_IMAGE` | `chat-api-nest:latest` |
| `CHAT_API_CONTAINER` | `teddy-chat-api` |
| `CHAT_HEALTH_TIMEOUT_SECONDS` | `180` |

별도 설치 경로라면 `CHAT_DEPLOY_ROOT`를 해당 repo의 **상위 디렉터리**로 지정한다. 예를 들어 `/srv/services/chat-api-nest` clone은 `CHAT_DEPLOY_ROOT=/srv/services`다. 호스트 포트 변경은 reverse proxy upstream에도 반영한다. 컨테이너 내부 `PORT=3044`, `HOST=0.0.0.0`, `NODE_ENV=production`은 `.env` 값과 무관하게 강제한다.

## HTTPS 및 SSE

확정 도메인은 `chat.lafamila.xyz`다. 공개 상태는 별도 검증한다. NAS 런북에 따라 Cloudflare DNS only 와일드카드 A 레코드와 개별 DNS 설정 충돌 여부, 기존 `LE-wildcard-lafamila.xyz` 인증서를 확인한다. `nas-proxy`는 DNS를 변경하지 않는다. 3044는 외부 인터페이스로 열지 않는다.

NAS 관리자 셸에서 **미리보기**:

```bash
nas-cert status
nas-proxy check
nas-proxy list
curl -q --noproxy '*' --max-time 5 -fsS -H 'Host: chat.lafamila.xyz' http://127.0.0.1:3044/api/health
nas-proxy add chat 3044 --https
```

Host, 포트, 접근 정책을 확인한다. 이미 일치하는 규칙은 다시 등록하지 않는다. 공개 승인 후에만 운영자가 `nas-proxy add chat 3044 --https --apply`로 적용한다. SSE는 HTTP 스트림이므로 WebSocket 옵션을 쓰지 않는다. API만이 아니라 웹·로그인·콜백을 포함한 호스트 전체를 전달한다. 원본 Host, Origin, 쿠키와 Set-Cookie, Authorization, CSRF·웹훅 헤더, 콜백 쿼리와 요청 본문을 보존한다.

내장 웹은 최초 `GET /api/web/me`에서 `csrfToken`을 받은 뒤 모든 웹 API 조회·변경과 `fetch` 기반 SSE 연결·재연결에 `X-CSRF-Token`을 보낸다. 프록시는 GET 요청에서도 이 헤더를 보존하고 값을 로그에 남기지 않는다. 외부 서비스의 Bearer 교환에는 이 헤더를 요구하지 않는다.

SSE `/api/events`의 buffering/cache를 끄고 heartbeat보다 충분히 긴 idle/read timeout을 설정한다. Synology reverse proxy를 포함해 앞단 프록시가 여러 개라면 모든 단계에 적용한다. Nginx 예시:

```nginx
location / {
    proxy_pass http://127.0.0.1:3044;
    proxy_http_version 1.1;
    proxy_set_header Host $host;
    proxy_set_header X-Forwarded-Proto $scheme;
    proxy_set_header Connection "";
    proxy_buffering off;
    proxy_cache off;
    proxy_read_timeout 3600s;
    proxy_send_timeout 3600s;
}
```

배정·TLS 확인:

```bash
nas-proxy test chat --https --path /api/health
nas-proxy check
nas-cert status
```

`TLS MATCH`, `CERT_AND_MAPPING=OK`, `tls_mapping_ok: true`를 확인한다. 인증서가 다르면 해당 443 호스트의 DSM 배정을, 502·504면 로컬 health와 게시 포트를 먼저 확인한다. 공유 기본 인증서는 바꾸지 않는다. 외부망에서 `https://chat.lafamila.xyz/api/health`의 JSON과 로그인·콜백·로그아웃까지 확인한다. Health는 liveness일 뿐 DB/Redis/Auth 및 사용자 흐름을 보장하지 않는다. 콜백 코드·쿼리·쿠키·JWT·Chat 토큰·credential·서명을 로그에 남기지 않는다.

## 웹훅과 서비스 정책

Chat 배포와 HTTPS 공개 후 OhAuth에서 Chat 구독의 활성 상태와 실제 전송 결과를 확인한다. 구독 전이나 전송이 꺼져 있던 동안의 변경은 소급 전송되지 않으므로 Chat 콘솔에서 서비스 목록을 갱신한다.

- Auth가 `POST /api/webhooks/services`에 `X-Auth-Webhook-Id`, `X-Auth-Webhook-Timestamp`, `X-Auth-Webhook-Signature`를 보낸다. Chat은 ID와 시각, 원본 본문에 대한 서명을 확인한다. 서버 시계를 동기화하고 프록시가 JSON을 다시 직렬화하거나 리다이렉트하지 않도록 한다.
- 웹훅은 변경 알림이다. Chat은 승인된 서버 credential로 OhAuth의 `GET /api/internal/services`를 다시 조회한다. 성공한 이벤트 ID의 중복 처리는 멱등이며 실패하면 Auth가 같은 ID에 새 시각·서명으로 재시도한다. 반복 실패하면 Auth 전송 이력에서 HTTPS, 서명 키, `service.read`를 확인하고 원인 해결 후 재시도한다.
- Chat 웹 시작·관리 화면 진입·수동 갱신·웹훅에서 서비스 목록을 동기화한다. 조회 장애 시 마지막 상태를 유지하되, 서명된 중지·보관 알림이 최신 스냅샷보다 오래되지 않았다면 서비스 UUID와 키가 일치하는 외부 서비스만 즉시 끄고 재시도를 요구한다. 복구 후 활성 상태를 확인하고 필요 시 관리자가 다시 켠다. 웹훅 자체로 권한을 올리지 않는다.
- 새 서비스는 기본 OFF이며 내장 `chat`은 외부 정책과 별개다. 관리자만 활성 서비스의 설정을 변경하고 이력에서 변경자·시각·변경 전후를 확인한다. 동시 수정 충돌 시 목록을 갱신하고 다시 검토한다.
- 전체 OFF는 모든 기능, 친구 OFF는 메시지·접속 상태·전용 이벤트, 접속 상태 OFF는 전용 이벤트를 끈다. 메시지와 전용 이벤트는 별개다. 기능 변경 시 해당 서비스 SSE를 닫고 새 정책을 적용한다. 전체 차단·서비스 비활성화·보관 시 해당 서비스 세션만 폐기한다. 다른 서비스의 세션과 계정의 관계·대화 이력은 유지한다. 기능 조정에는 환경파일 변경이나 재배포가 필요 없다.

### 연동 확인

| 서비스 키 | BFF 환경 | 콘솔 설정 |
| --- | --- | --- |
| `afterroom` | `CHAT_API_URL=http://teddy-chat-api:3044` (같은 `teddy-infra`에서 실제 컨테이너 이름 사용) | 전체·친구 ON |
| `puff-rush` | `CHAT_API_URL=https://chat.lafamila.xyz` | 전체·친구 ON |

두 BFF 모두 base URL에 `/api`를 붙이지 않는다. 소속 서비스가 OhAuth에서 활성 상태인지 확인하고 Chat 콘솔에서 목록을 갱신해 해당 키를 켠다. BFF가 서버에 보관한 각 서비스 access token으로 `POST /api/session/exchange` 후 `GET /api/friends`를 호출한다. 게임 자체 이용 권한은 해당 서비스가 검사한다. BFF 호출만을 위해 CORS를 열지 않는다.

1. 승인된 시험 계정 두 개로 로그인·친구 요청 및 수락·메시지 읽음을 확인한다. 두 서비스의 친구 목록에 같은 계정 관계가 표시되는지, `/api/events`의 ready·heartbeat가 지연 없이 도착하고 재연결 후 목록이 복구되는지 본다.
2. 일반 계정의 관리자 접근 거부, 최고 관리자의 OTP 확인·목록 갱신·변경 이력을 검증한다. 정책 차단 및 재활성화는 격리된 시험 서비스에서만 확인한다. 기존 사용자 연결을 시험 목적으로 해제하지 않는다.
3. Auth의 delivery 이력과 Chat의 마지막 동기화 시각을 비교한다. 정상 웹훅 응답은 `204`다. 전송 중 장애가 있었다면 콘솔에서 직접 갱신한 뒤 누락·중복과 상태를 확인한다.
4. 같은 브라우저의 두 탭에서 Chat을 열고 한쪽의 세션을 변경한다. 기존 탭이 변경을 감지하면 SSE를 닫고 이전 화면을 비운 뒤 `/login?expired=1`로 이동하는지 확인한다. 사용자 선택 전에는 자동 로그인하거나 새 계정의 대화를 표시하지 않아야 한다.

## DB 변경 및 복구 한계

컨테이너 시작 시 startup DDL이 웹 세션, 정책·이력, 최초 이관 및 동기화 상태, 웹훅 수신 기록을 추가한다. 별도 seed는 없다. 기존 nullable local ID 이관이 남았다면 해당 claim 발행 전에 Chat의 nullable 호환 버전을 먼저 적용한다. `login_id`의 NOT NULL을 해제하고 정확히 `''`만 NULL로 정규화하며 기존 관계/session/message와 unique index를 보존한다. ALTER의 table lock과 UPDATE를 고려해 배포 창을 잡는다.

**자동 rollback은 컨테이너만 복구하며 DB를 되돌리지 않는다.** 시작에 실패했더라도 startup DDL 일부는 이미 적용됐을 수 있다. 백업은 운영자가 별도로 보관/검증하고, DB 복구는 신규 데이터와 호환성을 검토한 별도 운영 절차로 수행한다. NULL 계정이 생긴 뒤 NOT NULL을 복원하거나 이를 가정하는 구버전으로 되돌리지 않는다. 운영 DB를 테스트/초기화하거나 shared Redis를 flush하지 않는다.
