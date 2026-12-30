---
status: COMPLETED
completed_at: 2026-12-30
completion_reason: "구현 및 격리 환경 검증 완료"
summary: "OhAuth 기반 웹 메신저 및 최고 관리자 전용 서비스 기능 제어, 기존 세션·실시간 인가, 배포 자산"
---

# Chat Web And Service Control

Canonical: workspace `.idea/completed/CHAT_WEB_AND_SERVICE_CONTROL_PLAN.md`.

OhAuth 기반 웹 메신저 및 최고 관리자 전용 서비스 기능 제어, 기존 세션·실시간 인가, 배포 자산. 단일 도메인 chat.lafamila.xyz에서 일반 사용자 개인 채팅과 관리자 설정을 분리한다. 관리자는 자신의 대화만 조회한다. 기존 서비스 로그인 계약과 승인 범위를 보존하고 인증·정책·웹훅 회귀를 추가한다. 단위·격리 DB·브라우저 연동, 타입 및 빌드 검증 기준은 root 계획을 따른다. 운영 배포·실사용 데이터·키 변경 금지. 다른 소유 레포의 계약 변경은 orchestrator에게 보고한다.

## 완료 및 검증

단일 호스트에서 개인 대화함과 최고 관리자 콘솔을 제공한다. DB 정책·세션·기능 의존성, 웹훅 재시도, SSE 재인가와 탭별 계정 격리, 친구·메시지·읽음 복구를 구현했다. 실제 격리 PostgreSQL/Redis를 포함한 130개 테스트와 데스크톱·모바일 브라우저 검증이 통과했다. 운영 등록과 NAS 공개는 별도다.
