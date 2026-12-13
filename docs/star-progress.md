# STAR PROGRESS 구현 및 검수

2026-12-13 · DEV 경제 설정 게시 완료 · Unity 연출은 로컬 작업본

## DEV 확인 범위

DEV S3의 `game-config/dev/v1/economy-release.json`을 읽기 전용으로 조회했다. Journey의 에너지 상한은 미지정으로 현재 서버 소스의 기본값 30을 사용한다. Collection의 방패 상한은 3, 초과 방패당 에너지는 3이다. 클로버 상한 5와 4시간 간격은 서버 코드 기준이다. 배포된 Player Lambda의 성장 계산, Drop, World, Game Config 모듈이 로컬 빌드와 일치했다. 게시 직전 DEV 진행 레코드 55건에서 지급 이력은 0건이며 최고 기록은 275별이었다.

전역 Drop 배수는 x1, x2, x3, x5, x10, x20, x30, x50, x100, x200, x300, x500, x1000이 모두 활성화되어 있었다. 월드 17개가 열려 있고 건설로 340별까지 도달 가능하다. 수리 비용을 제외한 월드별 건설비는 W1 4,250,000 YP, W10 14,951,000 YP, W15 30,071,750 YP, W17 39,769,875 YP다. W1~17 건설비 합계는 276,569,200 YP다. 실제 소요 일수는 유저별 YP 획득량과 수리 이력에 따라 달라진다.

## DEV 활성 밸런스

- 경제 릴리스 `4ded232d-9ff2-4218-9611-47d1f7c7549c`
- 이전 릴리스 `d2ca0ba0-b74f-4ab5-b175-b25d711d918e`
- BO 백업 ID `8d1135c2aea571ca798b0a91d40d9d87df5bf4fd400260f20bdfecd3ba452e88`
- 변경 경로 `journey.constructionStarUpgrades` 하나. S3와 BO를 재조회하고 백업 원본 및 나머지 설정의 일치를 검증했다.

| ID | 월드 | 누적 별 | 혜택 | 에너지 | 방패 | 클로버 | 최대 배수 |
|---|---:|---:|---|---:|---:|---:|---:|
| 시작 | 0 | 0 | x1, x2, x3 | 30 | 3 | 5 | x3 |
| `multiplier_5` | 1 | 20 | x5 | 30 | 3 | 5 | x5 |
| `energy_01` | 2 | 40 | 에너지 +5 | 35 | 3 | 5 | x5 |
| `multiplier_10` | 3 | 60 | x10 | 35 | 3 | 5 | x10 |
| `shield_01` | 5 | 100 | 방패 +1 | 35 | 4 | 5 | x10 |
| `multiplier_20` | 6 | 120 | x20 | 35 | 4 | 5 | x20 |
| `clover_01` | 8 | 160 | 클로버 +1 | 35 | 4 | 6 | x20 |
| `multiplier_30` | 9 | 180 | x30 | 35 | 4 | 6 | x30 |
| `energy_02` | 10 | 200 | 에너지 +5 | 40 | 4 | 6 | x30 |
| `multiplier_50` | 12 | 240 | x50 | 40 | 4 | 6 | x50 |
| `multiplier_100` | 14 | 280 | x100 | 40 | 4 | 6 | x100 |
| `clover_02` | 16 | 320 | 클로버 +1 | 40 | 4 | 7 | x100 |
| `energy_03` | 18 | 360 | 에너지 +5 | 45 | 4 | 7 | x100 |
| `multiplier_200` | 19 | 380 | x200 | 45 | 4 | 7 | x200 |
| `shield_02` | 21 | 420 | 방패 +1 | 45 | 5 | 7 | x200 |
| `multiplier_300` | 22 | 440 | x300 | 45 | 5 | 7 | x300 |
| `clover_03` | 24 | 480 | 클로버 +1 | 45 | 5 | 8 | x300 |
| `multiplier_500` | 26 | 520 | x500 | 45 | 5 | 8 | x500 |
| `energy_04` | 28 | 560 | 에너지 +5 | 50 | 5 | 8 | x500 |
| `multiplier_1000` | 30 | 600 | x1000 | 50 | 5 | 8 | x1000 |

W17까지 11개 혜택에 도달할 수 있다. 나머지 8개는 미개방 구간이다. W30 최종 능력치는 재조회한 설정을 사용해 가상 계정으로 0~600별을 순회하고 각 요청을 반복해 검증했다. 에너지 기술 상한은 100이다.

## BO 운영

EDIT는 게시된 ID와 종류를 유지한다. SAVE는 정렬과 누적값 계산을 마친 초안만 저장한다. CANCEL은 해당 편집을 취소한다. DELETE는 확인 후 초안에서 제거한다. 편집한 배수나 증가량이 기존 지급 내역과 다르면 변경 검증에서 해당 건수를 안내한다. 지급 이력을 조회할 수 없는 경우 별도 경고가 표시된다.


1. DEV LiveOps의 **왼쪽 메뉴 → STAR PROGRESS**에서 기본 해금 배수를 선택한다. x1은 항상 기본이다. 체크 해제 시 생성된 행의 필요 별을 입력한다. 값이 비어 있으면 검증을 통과하지 못한다.
2. 기본 해금 목록은 전역 활성 배수 중 활성 별 조건이 없는 배수로 계산한다. 두 목록을 중복 저장하지 않는다. 조건을 비활성화하거나 삭제하면 해당 전역 활성 배수는 모두가 쓸 수 있다. 전역에서 끌 때에는 연결한 조건도 비활성화하고 재활성화 시 두 설정을 함께 검토한다. 실제 획득한 권한은 그대로 남는다.
3. 용량은 증가량, 배수는 절대 배수를 입력한다. 별 오름차순, 같은 별에서는 ID 오름차순이다. 건설 1회당 1별이며 월드당 20별이다. 상한을 초과하는 활성 합계, 중복 ID·배수, 지원하지 않는 단계와 비활성 전역 배수의 활성 조건을 거부한다.
4. 적용된 혜택은 PROGRESS에 ID와 확정값을 보존한다. 필요 별이나 증가량 편집은 미해금 계정에 적용된다. 기존 해금자에게 추가로 부여하려면 새 ID를 쓴다. 삭제한 ID의 재사용은 차단하며 원본 백업 복원은 허용한다. 공개 배수 이력, 가입일별 예외와 DEV 계정 초기화는 사용하지 않는다.
5. 전체 변경 검증에서 적용 월드, 누적 능력치, 기본 용량 감소, 미개방 경고를 확인한다. 신규 필드를 읽는 서버와 클라이언트 호환성을 확인한 후 별도 승인으로 게시한다. 경제 릴리스와 Localization은 각각 게시해야 한다. 경제 설정 롤백은 이미 저장한 영구 혜택을 회수하지 않는다.

## 처리 경로

- WORLD COMPLETE의 기존 일반 보상 목록을 공개한 뒤, 같은 목록 영역에서 성장 아이콘과 수치 증가를 순서대로 보여준다. 이후 일반 보상 목록을 복원하고 기존 GET 입력을 받는다. 성장 혜택이 없으면 추가 대기 없이 기존 경로를 유지한다.

- 건설과 상태 초기화가 같은 계산기를 사용한다. 조건이 충족된 미적용 행을 버전 조건이 있는 트랜잭션으로 기록한다. 건설 응답의 `result.newlyUnlocked`는 해당 건설에서 도달한 단계만 포함하며 재시도 영수증은 Unity가 재연출하지 않는다.
- 에너지 용량은 지갑만 읽는 구매·보상 경로에서도 사용하도록 WALLET에 증가량과 최소 보장값을 함께 쓴다. 클로버는 FRIEND_HELP_CLOVER에 상한을 함께 쓴다. 새 상한 이전 시간은 기존 상한으로 정산한다. 클로버 레코드가 없으면 기존 5개에서 시작한다.
- 기존 서버의 720초 및 4시간 충전 간격, 신규 에너지 50, 초과 보유와 방패 변환 정책을 유지한다. Drop 투입은 전역 활성·계정 권한·실제 보유량·라운드 상태를 검사한다. 자연 충전 상한이 100이어도 보유량이 충분하면 x1000 투입이 가능하다. 봇과 Jackpot·Attack·Raid 정책은 변경하지 않는다.
- 기존 금색 별, Bingo 에너지, 친구 클로버, 방패 HUD와 같은 shield_0, 월드 진행 Fill, 내장 UISprite 9-Slice, TMP 폰트·머티리얼, 별 도착 연출 및 Positive 효과음을 사용한다.

## Unity 수동 검수표 — 미실행

- [ ] 설정이 없을 때 My Village 별 외형, 타이틀, 월드 게이지, 상자, Wallet, 건설 카드와 메인 화면이 기존과 동일하다.
- [ ] 별과 숫자를 각각 터치한다. 재터치, 외부 버튼, 주요 팝업, 화면 이동 시 닫히며 외부 버튼은 한 번의 터치로 동작한다.
- [ ] 누적 별 기준 다음 목표 한 개와 게이지를 확인한다. 같은 목표는 ID 순으로 표시한다. 완료 뒤에는 수동 터치에서만 전체 해금 안내가 나온다.
- [ ] 연속 건설 후 마지막 별 도착과 숫자 갱신 뒤 약 2.5초간 말풍선 하나만 표시한다.
- [ ] 네 혜택 각각의 아이콘, 제목, 전후 수치, 효과음, 파티클을 확인한다. 동시 해금과 연속 건설에서도 순차 표시하며 일반 안내가 겹치지 않는다.
- [ ] 마지막 별 → WORLD COMPLETE → 상자 및 보상 → 성장 연출 → 기존 전환 순서를 확인한다. 보상 없음, 기수령, 재시도, 강제 종료와 재접속도 확인한다.
- [ ] 30/30에서 30/35로 바뀌고 12분 뒤 31이 된다. 충전 완료 알림, 기존 진행 중 타이머와 초과 에너지 보존을 확인한다.
- [ ] 방패 3~5개의 전체 폭과 보상 이동 목적지, 초과 변환을 확인한다. 친구 화면 클로버 5~8개, 4시간 타이머, 초과분 표시, 도움 소비를 확인한다.
- [ ] 전역 13개 활성 상태에서 기본 해금과 별 조건을 바꾼다. x1000 해금 전, 해금 후 에너지 999 및 1000, 전역 중지와 재개 시 선택 및 투입을 확인한다.
- [ ] 화면비와 노치에 따른 Safe Area, 14개 언어 문구와 줄바꿈, 아랍어 RTL에서 아이콘 및 숫자 방향을 확인한다. 로컬 카탈로그의 아랍어·힌디어 비활성 정책은 유지했다. 비활성 언어는 별도 미리보기에서 확인한다.

## 변경 파일

### yalla-backend

- `config/dev/localization.json`
- `src/bingo.ts`
- `src/catalog-rewards.ts`
- `src/drop.ts`
- `src/friend-help.ts`
- `src/game-config.ts`
- `src/model.ts`
- `src/purchases.ts`
- `src/reward-distribution.ts`
- `src/world.ts`
- `tests/drop.test.ts`
- `tests/localization.test.ts`
- `tests/world.test.ts`
- `docs/star-progress.md`
- `src/construction-stars.ts`
- `src/star-rules.ts`

### yalla-ops

- `liveops/app.js`
- `liveops/index.html`
- `liveops/configs.test.ts`
- `liveops/configs.ts`
- `liveops/server.ts`
- `liveops/purchases.ts`

### YallaJourney

- `Assets/YallaDrop/Core/Backend/ServerDropContracts.cs`
- `Assets/YallaDrop/Core/Data/ServerWorldClient.cs`
- `Assets/YallaDrop/Editor/Localization/PreviewCatalog.json`
- `Assets/YallaDrop/Features/Collection/UI/ShieldStatusHUD.cs`
- `Assets/YallaDrop/Features/Friends/UI/FriendsPopup.cs`
- `Assets/YallaDrop/Features/Reward/UI/RewardClaimController.cs`
- `Assets/YallaDrop/Features/Shelter/UI/MyShelterGrowth.cs`
- `Assets/YallaDrop/Features/Shelter/UI/MyShelterVillageTransition.cs`
- `Assets/YallaDrop/Features/Shelter/UI/StarCounterHUD.cs`
- `Assets/YallaDrop/Features/Shelter/UI/VillageStarFlight.cs`
- `Assets/YallaDrop/Gameplay/Drop/Scripts/FiftyFiftyBettingController.Server.cs`
- `Assets/YallaDrop/Gameplay/Drop/Scripts/FiftyFiftyBettingController.cs`
- `Assets/YallaDrop/Prefabs/StarCounter/StarCounterHUD.prefab`
- `Assets/YallaDrop/Resources/Localization/English.json`
- `Assets/YallaDrop/Features/Shelter/UI/StarCounterHUD.Progress.cs`
- `Assets/YallaDrop/Features/Shelter/UI/StarCounterHUD.Progress.cs.meta`
