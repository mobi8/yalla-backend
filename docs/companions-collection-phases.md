# COMPANIONS / COLLECTION 구현 체크리스트

기획 원문은 [MASTER PLAN](companions-collection-master-plan.md), Unity 연동 계약은 [Phase 1 Backend API](sticker-album-api.md)를 참조한다.

- [x] Phase 1 · Backend Core
  - [x] 세 저장소 브랜치 및 상태 확인, 마스터 기획 보관.
  - [x] DEV 카탈로그 22세트·198장·Companion 23종·팩 4종 및 설정 검증.
  - [x] 공용 결정적 추첨 규칙, 스티커 인벤토리, Companion 초기화·선택, 세트 완료 트랜잭션.
  - [x] 반복 Journey Box 지급·복원과 Welcome 호환 계약.
  - [x] API 및 Gateway 정의, 로컬 회귀 검증.
  - [ ] 별도 승인 후 DEV 서버와 카탈로그 배포, 지원 Player로 통합 검증.
- [x] Phase 2 Revision · Costume 복원과 Companion 씬 분리
  - COMPANIONS/앨범/세트/상세, NEW 확인, My Village 동물 선택.
  - 공유 임시 아트 키를 기본 Camel 원본에 매핑. Editor 전용 미리보기. Costume 화면·CP·선물·Welcome 유지.
  - Unity 실행·테스트·빌드는 수행하지 않았다. [사용자 확인 절차](../../YallaJourney/Documentation/CompanionsCollectionPhase2.md).
- [x] Phase 3 · 독립 Sticker 앨범 소스 구현
  - 기존 Journey, Daily Gifts, Bingo, World Complete에 확정 팩 지급을 연결하고 기존 보상을 유지한다.
  - 세트·앨범 자동 지급과 Unity 영수증 공개를 추가했다. [Phase 3 계약과 검증 범위](sticker-phase3.md).
  - [ ] 지원 Player 기기 확인과 DEV 활성화는 별도 검증 및 승인 후 진행.
- [x] Phase 4 · BO & Balance 로컬 구현
  - 카탈로그 편집, 팩 재현 시뮬레이션, 수집 경제 분석, DEV 비교·버전·롤백 경로를 구현했다. [운영 계약과 배포 범위](sticker-phase4.md).
  - [ ] 승인 후 DEV 런타임 및 설정 게시, 실제 기기에서 팩 수령 및 개봉 확인.
- [ ] Phase 5 · Social & Exchange
  - 중복 교환, 친구 선물 및 요청. 공용 세트 완료 규칙 재사용.
- [ ] Phase 6 · Content & Release
  - 정식 아트·번역·행동 데이터, iOS Player와 원격 콘텐츠, 운영 밸런스 확정 및 출시.

## 작업 시작 상태

2026-12-24 로컬 확인. 사전 검토에 사용한 HEAD와 모두 같았다.

| 저장소 | 브랜치 | HEAD | 작업 트리 |
|---|---|---|---|
| yalla-backend | `codex/dev-costume-liveops` | `f6253e4` | 변경 없음 |
| YallaJourney | `codex/unity-activity-and-presentation` | `ae4beb5` | 기존 `Assets/TextMesh Pro/Resources/Fonts & Materials/LilitaOne SDF.asset` 변경 보존 |
| yalla-ops | `codex/dev-costume-liveops` | `6dc808c` | 변경 없음 |
