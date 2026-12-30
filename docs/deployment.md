# 운영 배포

이 문서는 NAS 운영자가 실행하는 절차다. 문서와 스크립트를 추가하는 것만으로 실제 배포, DNS 변경, Auth 등록, DB 생성/변경을 수행하지 않는다. Root compose는 공유 인프라 전용이며 chat 앱을 추가하지 않는다.

## 기본 구성

| 항목 | 기본값 / 계약 |
| --- | --- |
| NAS 저장소 | `/volume1/www/_System/chat-api-nest` |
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

## 운영 환경변수

`.env.example`은 **로컬 개발 템플릿**이며 `NODE_ENV=development`, localhost 및 개발용 DB 계정을 포함한다. 그대로 운영에 사용하지 않는다. NAS의 저장소 `.env` 하나를 운영자가 안전하게 관리한다. 별도 `.env.production`/`.env.deploy`는 만들지 않는다. `.env`는 Git에 커밋하거나 이미지에 복사하지 않고, 접근 권한을 제한한다.

아래는 기존 전체 환경변수의 운영 형태다. `REPLACE_WITH_CHAT_DB_PASSWORD`는 실행 가능한 비밀번호가 아닌 placeholder이며 반드시 교체한다. DB 비밀번호의 URL 특수문자는 percent-encode한다. Docker `--env-file`에 맞춰 한 줄에 `KEY=value` 하나씩, 값의 따옴표/인라인 주석/셸 변수 치환 없이 기록한다. 비밀은 `.env`나 secret manager에만 넣고 명령행·문서·로그에 붙이지 않는다.

```dotenv
NODE_ENV=production
PORT=3044
HOST=0.0.0.0
DATABASE_URL=postgresql://chat_app:REPLACE_WITH_CHAT_DB_PASSWORD@teddy-postgres:5432/teddy_chat
REDIS_URL=redis://teddy-redis:6379/0
REDIS_PREFIX=chat:prod
REDIS_COMMAND_TIMEOUT_MS=1500
REDIS_CONNECT_TIMEOUT_MS=3000

AUTH_ISSUER_URL=https://auth.lafamila.xyz
AUTH_API_BASE_URL=https://auth.lafamila.xyz
AUTH_JWKS_URL=http://auth-api-nest:3032/oauth/jwks
AUTH_ALLOWED_SERVICE_KEYS=game-platform,body-lab,todo
AUTH_HTTP_TIMEOUT_MS=5000
AUTH_SERVICE_KEY=chat
AUTH_SERVICE_KEY_ID=
AUTH_SERVICE_SECRET=
CHAT_SESSION_TTL_SECONDS=900

PRESENCE_TTL_SECONDS=75
PRESENCE_HEARTBEAT_SECONDS=25
PRESENCE_REAPER_BUDGET_MS=2000
CHAT_DEFAULT_PAGE_LIMIT=30
CHAT_MAX_PAGE_LIMIT=100
CHAT_RATE_LIMIT_PER_MINUTE=120
CHAT_EXCHANGE_RATE_LIMIT_PER_MINUTE=20
CHAT_ALLOWED_ORIGINS=
```

- `AUTH_ALLOWED_SERVICE_KEYS`의 `game-platform,body-lab,todo`는 소비 서비스 예제다. 운영자가 **실제로 사용하는 서비스만** 선택한다. 비어 있거나 wildcard/sample 값이면 배포를 거부한다.
- `AUTH_ISSUER_URL`은 토큰의 실제 `iss`와 문자열이 정확히 같아야 하는 공개 HTTPS issuer다. 위의 공개 Auth URL과 끝의 `/` 유무도 실제 발행값에 맞춘다. 내부 통신을 위해 issuer를 `http://auth-api-nest:3032`로 바꾸지 않는다.
- `AUTH_API_BASE_URL`과 `AUTH_JWKS_URL`은 컨테이너에서 접근 가능한 전송 주소다. 공개 HTTPS 또는 **운영자가 관리하는 신뢰된 내부 Docker network의 호스트**에 한해 HTTP를 쓴다. 내부 HTTP에는 end-to-end TLS 보호가 없으므로 외부/비신뢰 호스트에 사용하지 않는다. 기본 내부 Auth 컨테이너 이름은 `auth-api-nest`, 포트는 `3032`다. 자격증명·query·fragment가 들어간 Auth URL은 금지한다.
- `AUTH_SERVICE_KEY=chat`만 있고 ID/secret이 **둘 다 비어 있으면 정상 fallback**이다. 전역 directory가 필요할 때만 아래 onboarding 절차로 발급받은 두 값을 함께 넣는다. 하나만 설정하거나 sample 값을 넣으면 배포를 거부한다.
- `CHAT_ALLOWED_ORIGINS`는 브라우저 소비 서비스의 정확한 HTTPS origin을 쉼표로 구분한다. 경로·마지막 `/`·wildcard·중복 기본 포트 표기는 넣지 않는다. 예를 들어 실제 사용 중인 웹 origin 하나가 `https://lab.lafamila.xyz`라면 그 origin만 넣는다. Native 앱만 쓰면 비워 둔다. Chat API 도메인이나 OIDC callback 목록이 아니다.
- timeout/TTL/page/rate 값은 양의 정수여야 한다. Heartbeat는 presence TTL보다 작고, 기본 페이지 크기는 최대 페이지 크기 이하여야 한다. 생략한 숫자 설정은 기존 애플리케이션 기본값을 사용한다. Redis prefix는 `chat:prod` 또는 별도 인스턴스용 `chat:prod:<suffix>`를 사용한다.

### 선택형 전역 계정 검색

Chat 자체에는 **OIDC client/client secret, callback, 로그인 페이지가 필요 없다**. 각 소비 서비스 BFF가 기존 OhAuth 로그인/refresh를 담당하고 서버에 보관한 access token을 교환한다. Chat 토큰만 해당 앱/브라우저에 전달한다. Directory credential을 OIDC secret이나 다른 서비스 credential로 대신하지 않는다.

1. 운영자가 OhAuth `https://auth.lafamila.xyz/login` 또는 루트 `/`에서 root superadmin 계정으로 로그인하고 OTP 인증을 완료한다. 관리자 암호/OTP를 chat `.env`에 넣지 않는다.
2. `/service`에서 서비스 onboarding 요청을 준비한다. `serviceKey=chat`, category `communication`, `permissions=[]`, `oidcClients=[]`, backend credential 이름 `chat-directory`, scopes `["account.search"]`를 지정한다.
3. Auth 관리자가 요청을 검토/승인한다. 승인 또는 rotation 때 한 번 표시되는 **원문 issued key ID와 secret**을 각각 `AUTH_SERVICE_KEY_ID`, `AUTH_SERVICE_SECRET`에 넣고 `AUTH_SERVICE_KEY=chat`을 유지한다. 해시·관리자 토큰·기존 서비스 secret을 넣지 않는다. 원문은 나중에 다시 조회할 수 없다.
4. Directory를 사용하지 않으면 ID와 secret을 모두 비워 둔다. 이 경우 이미 chat session을 교환한 계정만 검색하는 기존 동작을 유지한다.

## 배포 전 확인

1. 배포할 변경이 저장소의 배포 대상 브랜치에 반영되어 있는지 확인한다. `.env`/비밀은 업로드 대상 소스와 분리한다.
2. 운영자가 **chat 전용 DB를 백업하고 복구 가능성을 확인**한다. 첫 부팅도 startup DDL을 수행한다. 스크립트는 DB 백업/생성/권한 변경을 자동 수행하지 않는다.
3. 공유 인프라/network, 최소 권한 DB role, 실제 Auth issuer, 필요한 서비스 allowlist와 선택형 directory 발급값을 확인한다. 운영/개발 `.env`를 섞지 않는다.
4. 아래 dry-run을 읽고, reverse proxy와 실제 공개 도메인을 운영자가 결정한 뒤 배포한다. 도메인은 아직 확정되지 않았다.

검증기만 실행할 때는 Node 24에서 다음 명령을 사용한다. `.env`의 유효값을 검사하고 네트워크/DNS/DB/Redis/Auth에 접속하지 않는다. 아래 세 값은 배포 스크립트가 Docker에도 강제하는 유효 컨테이너 값이다.

```bash
cd /volume1/www/_System/chat-api-nest
NODE_ENV=production PORT=3044 HOST=0.0.0.0 \
  node --env-file=.env scripts/validate-production-env.mjs
```

성공 시 출력 없이 종료 코드 `0`, 실패 시 **문제가 있는 KEY 이름만** stderr로 출력하고 코드 `1`로 종료한다. URL/secret/전체 환경값은 출력하지 않는다. 오프라인 검사는 URL 형태와 알려진 loopback/private 주소 분류를 검사할 뿐, DNS가 실제로 어디를 가리키는지·내부 호스트의 신뢰성·DB role의 실권한·토큰의 실제 issuer 일치 여부를 증명하지 않는다. Auth 전송 HTTP는 Docker DNS 단일 호스트/내부 suffix 또는 private IP만 허용한다. DB URL query는 접속 계정/DB/호스트 우회를 막기 위해 `sslmode`만 허용한다.

## 실행

처음 설치할 때만 기존 경로가 비어 있음을 확인하고 저장소를 clone한다. Private GitHub 저장소라면 NAS 사용자의 credential helper 또는 SSH key를 먼저 설정하며 URL에 토큰을 직접 넣지 않는다. 이미 clone한 저장소를 삭제하거나 덮어쓰지 않는다.

```bash
cd /volume1/www/_System
git clone --branch main https://github.com/lafamila/chat-api-nest.git
```

저장소 clone의 repo-owned 스크립트를 직접 실행하는 것이 기본 경로다.

```bash
cd /volume1/www/_System/chat-api-nest
bash scripts/deploy-prod.sh --dry-run
# DB 백업과 운영 설정 확인 후 실제 배포:
bash scripts/deploy-prod.sh
```

Workspace checkout과 wrapper가 있는 환경에서는 wrapper가 같은 repo-owned 스크립트를 호출한다. Wrapper의 설치 위치는 환경마다 다를 수 있다. 아래는 workspace가 `/volume1/www/_System`에 있고 `.scripts/`가 설치된 경우의 예다.

```bash
cd /volume1/www/_System
bash .scripts/deploy-chat-prod.sh --dry-run
bash .scripts/deploy-chat-prod.sh
```

`--dry-run`은 배포 계획만 보여 주며 **Docker/Git 명령을 실행하지 않고 비밀 값을 출력하지 않는다**. 실제 배포는 이미지 준비 후 새 이미지 안에서 `--network none`으로 `node scripts/validate-production-env.mjs`를 실행한다. 이 preflight는 `.env`와 강제 컨테이너 값을 검사하며 서비스를 시작하거나 외부 접속을 하지 않는다. 실패하면 기존 서비스 교체를 진행하지 않는다. 최종 이미지는 검증기 파일 하나만 추가로 포함하며, 테스트나 전체 scripts 디렉터리를 runtime에 복사하지 않는다.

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

**`chat.lafamila.xyz`는 설명용 예시일 뿐 확정/배포된 도메인이 아니다.** 실제 DNS/TLS/reverse proxy 설정은 운영자가 결정한다. 공개 진입점은 HTTPS, NAS upstream은 `http://127.0.0.1:3044`를 사용하고 호스트 포트를 외부 인터페이스로 직접 열지 않는다. 다른 컨테이너의 BFF는 같은 network에서 `CHAT_API_URL=http://teddy-chat-api:3044`를 사용할 수 있다. BFF가 `/api/session/exchange`를 URL root에서 만들기 때문에 이 값에는 `/api`를 붙이지 않는다.

SSE `/api/events`의 buffering/cache를 끄고 heartbeat보다 충분히 긴 idle/read timeout을 설정한다. Synology reverse proxy를 포함해 앞단 프록시가 여러 개라면 모든 단계에 적용한다. Nginx 예시:

```nginx
location /api/ {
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

배포 후 health, 실제 소비 서비스의 token exchange, 친구 목록, SSE 연결/heartbeat/재연결을 확인한다. JWT 원문·chat token·directory secret을 access log나 진단 출력에 남기지 않는다. Health는 liveness이며 DB/Redis/Auth 전체 준비 상태나 실제 사용자 흐름 성공을 대신하지 않는다.

## DB 변경 및 복구 한계

컨테이너 시작 시 `DatabaseService.migrate()`가 테이블/인덱스 생성과 기존 nullable local ID DDL을 적용한다. `login_id`의 NOT NULL을 해제하고 정확히 `''`만 NULL로 정규화하며 기존 관계/session/message와 unique index를 보존한다. ALTER의 table lock과 UPDATE를 고려해 배포 창을 잡는다. Chat 버전을 먼저 배포한 후 Auth 담당자가 새 claim을 발행하는 기존 rollout 순서를 유지한다.

**자동 rollback은 컨테이너만 복구하며 DB를 되돌리지 않는다.** 시작에 실패했더라도 startup DDL 일부는 이미 적용됐을 수 있다. 백업은 운영자가 별도로 보관/검증하고, DB 복구는 신규 데이터와 호환성을 검토한 별도 운영 절차로 수행한다. NULL 계정이 생긴 뒤 NOT NULL을 복원하거나 이를 가정하는 구버전으로 되돌리지 않는다. 운영 DB를 테스트/초기화하거나 shared Redis를 flush하지 않는다.
