---
status: COMPLETED
summary: "Chat 배포 script·production env 검증·NAS 설정 안내 실행."
---

# Chat Deployment Execution

Canonical: `/Users/lafamila/work/teddy/.idea/completed/CHAT_DEPLOYMENT_PLAN.md`.

기존 Nest API/인증/세션/메시지 동작은 변경하지 않는다. 실제 DB·Redis·운영 컨테이너는 건드리지 않고 Bash/mock/env 단위 회귀와 네이티브 빌드/기본 테스트로 검증한다. 배포 도구는 이전 컨테이너의 이름/실행 상태를 보존하고 DB 상태를 자동 롤백한다고 약속하지 않는다.

실제 `.env`나 비밀값은 커밋/출력하지 않는다. 서비스 전용 DB role, 정확한 public issuer, 허용 source service keys, optional `chat` directory credential과 SSE proxy 설정을 문서화한다. 사용자 지정 GitHub 원격 main push까지 확인한다.

## 검증 결과 (2026-12-30)

- repo-owned deploy sh와 runtime 포함 오프라인 validator를 구현했다. 배포 도구는 main/원격/lock·env를 확인하고 tracked HEAD만 빌드하며, loopback 바인딩·이전 컨테이너 상태 보존·복구를 수행한다.
- 보호형 native build + 전체 기본 테스트: 78개 통과, 실제 PostgreSQL/Redis가 필요한 2개는 명시적으로 제외했다. 구성은 기존 회귀 32개, env 19개, 배포 mock 27개다.
- Bash/JS 문법·TypeScript/diff 검사 통과. 초기 배포, 기존 중지 상태, 오류·다른 서비스 응답·기존 lock·자가 갱신·비밀값 비노출을 모의 검증했다.
- 실제 Docker 이미지 빌드/NAS 배포/DB 및 Redis 변경/도메인 등록/Auth credential 발급은 실행하지 않았다. 필수 운영 값과 수동 절차는 `docs/deployment.md`를 따른다.
