# LiveOps Manager 사전 조사

2026-11-29 Asia/Dubai · Backend HEAD `5cd5e65` · Unity HEAD `ef50180` · Ops HEAD `63b014b`

조사 경로는 `/Users/lewis/Developer/yalla-backend`, `/Users/lewis/Developer/YallaJourney`, `/Users/lewis/Developer/yalla-ops`다. 세 번째 경로가 독립 Telegram 운영 도구의 실제 Git 루트다. 표의 값은 현재 워킹트리의 DEV Config와 실행 코드에서 확인한 값이다. S3 배포본과 활성 Lambda 환경의 일치 여부는 AWS 확인 범위에 따로 기록한다. Unity 경로의 `U/`는 `../../YallaJourney/Assets/YallaDrop/`를 뜻한다.

## 구현 상태

DEV용 웹 관리 화면과 원자적 경제 릴리스는 [yalla-ops 실행 가이드](../../yalla-ops/README.md#dev-liveops)를 참조한다. DEV 조회·검증에 사용할 수 있으며 게시 잠금이 기본이다. Drop 정산 요율은 이제 서버의 Journey Config에 포함할 수 있다. 기존 값과 진행 중 라운드의 규칙은 유지된다. 아래 표는 변경 전 조사 당시의 배포 상태다.

### Welcome Box 및 순차 거리 상자

DEV 저장소 기본안은 Welcome 5m / 신규 계정 1회와 Journey 300m / 반복이다. Special은 독립 보상표가 비활성 상태다. LiveOps에서 상자 종류·필요 거리·지급 방식·우선순위를 편집한다. Welcome/Special 풀은 Journey 보상표와 별도로 검증하되 같은 경제 릴리스로 게시한다. 로컬 구현과 DEV 배포 상태는 구분한다. [지급·수령 및 배포 계약](distance-ranking-and-activity.md#welcome-box와-거리-상자-진행)

### Daily Gifts 출석 보상

- 서버는 해당 UTC 날짜의 첫 출석 요청에 하루 한 번 지급한다. 미접속일은 출석 단계를 소모하지 않으며 DAY 7 다음 출석일은 DAY 1이다.
- `POST /daily-gifts/open`은 출석 단계, 보상 지급, 영수증을 원자적으로 저장하고 가장 오래된 미확인 영수증을 반환한다. GET 후 `POST /daily-gifts/ack`로 표시를 확인한다. 강제 종료나 재접속 후 미확인 영수증이 다시 표시되어도 추가 지급은 발생하지 않는다.
- 방패에는 Collection의 보유 한도와 초과 에너지 변환을, 클로버에는 기존 친구 도움 보상 정책을 적용한다. Config 변경은 새 지급에 적용되며 기존 단계와 확정 영수증은 보존한다.

저니 박스는 Journey 보상표, 빙고 박스는 Bingo Box 구성·확률을 사용한다. 브론즈·실버·골드 코스튬 박스는 월드 보상 Config의 등급별 풀에서 코스튬을 뽑고 설정된 재화를 함께 지급한다. 박스는 품목별 1~20개이며, 서버가 출석 요청에서 개봉 결과와 인벤토리 지급을 영수증에 확정한다.

AWS DEV의 초기 버전은 `daily-gifts-v1`이다. 운영자가 이후에 게시한 설정은 S3 배포본을 기준으로 확인한다.

[DEV 초기 Config](../config/dev/daily-gifts.json) · [LiveOps 운영 기준](../../yalla-ops/README.md#daily-gifts)

### iOS Bundle ID 및 푸시 토픽

Unity iOS Bundle ID는 com.yalladrop.game이다. DEV Push는 기존 Router·Worker·SQS·DLQ를 재사용하며 로컬 구현에서 FCM과 Live BO 정책 갱신을 추가했다. 2026-12-03 AWS에서 확인한 배포값은 직접 APNs 채널과 remoteEnabled=false였다. 배포 및 Firebase·APNs 설정 절차는 [Push Notification 운영 문서](15-notification-hub.md)를 참조한다.

### Referral Rewards

- 서버는 초대 링크의 코드로 친구 요청을 보낸 신규 계정 중 계정 생성 후 24시간 이내의 첫 유효 귀속을 집계합니다. 친구 요청과 같은 트랜잭션에서 귀속과 Pending만 기록합니다. 초대받은 계정이 귀속 당시 설정된 Bingo 라인 수를 완료하면 Bingo 진행 저장과 같은 트랜잭션에서 Qualified로 바꾸고 초대한 플레이어의 실적을 한 건 기록합니다. 24시간 제한은 최초 귀속에 적용됩니다. 실적과 지급 이력은 기능 비활성화 및 설정 롤백 이후에도 유지됩니다.
- `GET /friends/referral`은 DEV 플레이어의 누적 성공 건수와 현재 보상 단계를 반환합니다. `POST /friends/referral/claim`은 활성 설정 버전과 달성을 확인하고, 지갑·인벤토리·단계 영수증을 원자적으로 변경합니다. 서버는 같은 단계 ID 또는 이미 지급한 달성 인원에 대한 재지급을 방지합니다.
- DEV S3의 `game-config/dev/v1/referral-rewards.json`은 독립 설정입니다. 미게시 상태의 기본값은 비활성화, 보상 단계 0개입니다. 실제 운영 게시·롤백은 [DEV LiveOps Referral Rewards](../../yalla-ops/README.md#referral-rewards)에서 수행합니다.
- 백엔드 배포 후 기존 `FRIENDS#REFERRAL` 기록을 이관한 다음 기능을 활성화합니다. 프로젝트 루트에서 `AWS_PROFILE=yalla-dev AWS_REGION=ap-south-1 npx tsx scripts/backfill_referral_credits.ts --table <DEV_PLAYER_TABLE>`로 후보 수를 확인합니다. 결과를 확인한 후 같은 명령에 `--apply`를 추가하면 누락된 귀속을 이관합니다. 현재 서버 보드가 귀속 이후에 시작된 경우에만 저장된 라인을 이관하며, Bingo 증거가 부족한 기록은 Pending 상태로 유지합니다. 출처가 검증되지 않은 과거 실적 키는 집계에서 제외됩니다. 이관은 재실행할 수 있고 보상 지급은 별도 수령 요청에서 처리합니다.

## 분류 및 읽는 법

- **A** 기존 서버 S3 Config로 관리 가능. 서버와 앱 코드 수정 없이 지원 범위 안의 값을 바꿀 수 있다. 현재 Telegram 편집 기능은 없으며, 표의 ‘게시’는 기존 CLI 또는 별도 S3 운영 절차를 뜻한다.
- **B** Unity 데이터·표시 설정을 서버 응답으로 이전하면 관리 가능. 신규 계약을 처음 지원하는 앱은 한 번 재빌드가 필요하다.
- **C** 서버 또는 Unity에 고정된 규칙이나 인프라 파라미터. 서버만 바꾸면 되는지, Unity 표시도 함께 바꿔야 하는지 표에 명시한다.
- **D** 현재 계약에서 제공되지 않는 기능. **E** 외부 서비스가 최종 관리하는 항목.
- **60초 캐시**는 Lambda 실행 인스턴스별 TTL이다. 저장 후 캐시 만료 시점에 들어온 다음 읽기부터 적용된다. 클라이언트 표시 갱신과 정산에 고정된 스냅샷은 따로 적용된다.

## 월드, 거리, 컬렉션, 상점

| 분류·항목 | 현재 값과 저장 구조 | 결정권, S3, 수정 및 재빌드 | 기존 유저·세션 및 반영 시점 |
|---|---|---|---|
| A 월드별 건물·레벨 가격 | [world-buildings.json](../config/dev/world-buildings.json) `defaults/buildings/levels`, `worldOverrides`. 전 100개 월드에 공통 5종 Shelter, Ice Cream Shop, Clothing Shop, Water / Well, Treasury / Chest. 레벨 1 시작, 레벨 5 최대. 각 건물의 1→2, 2→3, 3→4, 4→5가 모두 10 YP, 건물당 40 YP, 월드당 200 YP. 월드/건물 오버라이드 0건. | 서버 [world-config.ts](../src/world-config.ts), [world.ts](../src/world.ts). 건물 오버라이드 → 월드 오버라이드 → 기본값. S3, DEV 게시 CLI, 재빌드 없음. | 기존 건물 레벨과 지출 유지. 다음 신규 업그레이드·수리 intent에 적용. 앱이 이전 catalog revision을 보내면 `CONFIG_CHANGED`, 이미 저장된 intent는 가격·정의 스냅샷 유지. |
| A 월드 활성화·완료 보상 | [world.json](../config/dev/world.json) `enabled/contentState/asset keys/unlockAfterWorldId/nextWorldId`, [world-rewards.json](../config/dev/world-rewards.json) `confirmed/completionRewards`. Dunes, Canyon, Oasis, Bazaar, Palace, Night City, Golden Temple, world-008~015가 READY/활성/보상 확정, 각 100 YP. world-016~100은 PLANNED/비활성/미확정/보상 배열 비어 있음. | 서버가 순서·체인·아트 참조·보상 유효성을 확인. Unity가 실제 Addressables 아트를 로드한다. 기존 Player에 해당 아트와 키가 이미 제공되면 S3 게시로 활성화 가능. 신규 아트는 호환 Addressables 게시, 신규 코드·비호환 Player 계약은 앱 빌드 필요. | 완료 지급은 월드당 1회, 완료 기록 유지. 모든 건물 Lv5에서 완료, 다음 월드 잠금 해제와 실제 진입 가능 여부는 별도. 캐시 후 신규 intent에 적용. 현재 유저가 머무는 월드를 끄면 업그레이드/완료 등 신규 명령이 차단될 수 있다. |
| C 월드 구조 상수 | [world-config.ts](../src/world-config.ts), [world.ts](../src/world.ts), U/`Core/Data/MyShelterWorlds.cs`. 5개 건물, Lv1~5, 선형 월드 체인, `ALL_BUILDINGS_MAX`, 보상 지급 지원은 ENERGY/YALLA_POINT/DIAMOND. | 서버 스키마·명령과 Unity 데이터/UI 계약. 현 스키마의 literal/길이 제약은 S3 편집 불가. 구조 변경에는 양쪽 개발과 앱 빌드 필요. | 기존 월드 레코드·완료 영수증·레벨 배열 호환 필요. 신규 서버/앱 계약 적용 이후. |
| A 거리 상자 | [journey.json](../config/dev/journey.json) `distancePerChest:"300"`, REPEATING. YP 100/250/500이 35/25/15%, 에너지 3/5가 20/5%. 가중치 합계 10,000. 고정 보상과 ONCE도 스키마에서 지원. | 서버 [drop-economy.ts](../src/drop-economy.ts), [drop.ts](../src/drop.ts), [bingo.ts](../src/bingo.ts). S3/DEV 게시 가능, 앱 빌드 없음. Unity `ProgressionChestRewards.cs`의 300/20 Energy 및 월드 100 YP는 로컬 경로 값. | 캐시 이후 발급한 Drop 라운드부터. 발급 시 규칙 저장, 스냅샷이 없는 레거시 라운드는 정산 시 조회. 절대거리 체크포인트로 과거 거리 소급 지급 방지. 빙고 상자 권리는 획득 시점 테이블을 사용. |
| C 정산 거리·획득 요율 | [drop-economy.ts](../src/drop-economy.ts) YP=10×결과배율×투입 에너지. 거리 기본 Y/A/L 5, Star 10, Crown 20, Camel 30에 같은 배율을 곱함. 예측 불일치 ×1, 일반 일치 ×2, Gold 일치 ×8. | 서버, S3 없음. 서버 개발·배포 필요. UI의 예상값·설명까지 바꾸려면 Unity 상수와 표시 경로도 함께 검토. | 누적 거리·기지급 YP 유지. 신규 배포의 settle 함수가 기존 ISSUED 라운드에도 호출될 수 있으므로 원격화에서는 요율까지 발급 시 고정해야 한다. |
| A 컬렉션 | [collection.json](../config/dev/collection.json). Crown 3→Jackpot 1, Y/A/L 1/2/2→Raid 1, 문자 저장 한도 5/10/10. Star 5→Energy 5, Camel 5→Shield 1(최대 3), 초과 방패 1개당 Energy 3. 티켓 최대 2,147,483,647. | 서버 [game-config.ts](../src/game-config.ts), [drop-economy.ts](../src/drop-economy.ts). S3/DEV 게시. 변경 가능한 수치 범위에 한해 앱 빌드 없음. YALLA 필요 개수, 보상 타입·일부 수량과 overflow 정책은 스키마/코드 고정. 문자 초과는 누적 제한, 티켓 증가로 한도 초과 시 정산 오류. | 발급 라운드별 스냅샷. 기존 진행량/티켓 유지. 문턱을 내리면 해당 심볼의 다음 정산에서 저장 진행량이 새 문턱과 합산되므로 시뮬레이션 필요. |
| A 잭팟 | [jackpot.json](../config/dev/jackpot.json). 1장, 6슬롯, YP 100/250/500/1000/2500/5000에 각각 35/25/18/12/8/2%. | 서버 [bonus.ts](../src/bonus.ts) RNG 및 지급. S3/DEV 게시로 가중치·보상 수정, 앱 빌드 없음. 비용 1장, 6슬롯, YP 타입은 스키마 고정. | 다음 스핀 시작에서 적용. 기존 결과·미확인 스핀의 설정/지급 유지. |
| A 코스튬 상점 가격·판매 여부 | [저장소 DEV 기준](../config/dev/raid.json) `raid.data.costumePrices`의 판매 SKU 21개는 각 1 CP다. 판매 목록, CP 잔액과 가격 견적을 확인하며 보유 SKU도 반복 구매할 수 있다. | 서버 [bonus.ts](../src/bonus.ts)와 LiveOps 코스튬 메뉴. 판매 SKU에서 제거하면 새 구매가 중단된다. | 성공한 구매마다 수량 +1. 기존 보유분과 착용 상태는 유지한다. |
| A 코스튬 선물 일일 발송 한도 | `raid.data.costumeGiftDailyLimit`. 생략 시 5, 0이면 발송 중단. 계정당 전체 성공 발송을 합산하며 UTC 00:00 초기화. | LiveOps 코스튬 메뉴와 기존 경제 Config 검증·Publish·Rollback 사용. 서버가 재고 트랜잭션에서 함께 집계한다. | Config가 갱신돼도 같은 UTC 날짜의 성공 발송 건수는 유지한다. [구현·검증·배포 상태](10-bundle21-implementation.md#코스튬-상점과-선물) |
| B 코스튬 이름·슬롯·아트 | U/`Core/Data/CamelCostumes.cs` 21개 상품과 6개 기본 슬롯, U/`Resources/CamelCostumeAssets.asset` 렌더 자료. 서버의 장착 검증은 SKU 접두어와 보유 여부 사용. | Unity가 표시·렌더 최종 결정. S3 가격에 신규 SKU만 추가해도 기존 앱에 카드가 생기지 않는다. 원격 카탈로그 계약·주소 기반 아트 및 장착 검증 정합화에 서버/Unity 개발과 최초 앱 빌드 필요. | 기존 SKU ID/슬롯 보존 필요. 원격 클라이언트에서는 카탈로그·아트 갱신 시 적용. |
| D 코스튬 판매 정책 확장 | 기간·지역·세그먼트·할인·구매 제한 스키마 및 실행 경로 확인되지 않음. | S3 직접 관리 불가. 서버 판정/견적 및 Unity 안내 개발 필요, 신규 UI 계약은 앱 빌드. | 기존 소유권 유지와 만료 직전 견적 정책을 설계해야 함. |

## 에너지·Drop 및 대전

| 분류·항목 | 현재 값과 저장 구조 | 결정권, S3, 수정 및 재빌드 | 기존 유저·세션 및 반영 시점 |
|---|---|---|---|
| C 에너지·스타터 | [drop-economy.ts](../src/drop-economy.ts) 서버 자연 충전 +1/720초, 자연 충전 상한 50, 보상은 50 초과 가능. WALLET에 anchor/high-water 저장. [starter.ts](../src/starter.ts) 최초 Energy 50, YP/Diamond 0. [drop.ts](../src/drop.ts) 투입 1~3. Unity `EnergyRecharge.cs` 로컬 경로 +3/10초/50, 서버 HUD·알림 계산에도 720/50 상수 존재. | 서버 지갑, Unity 카운트다운. S3 없음. 원격 변경에는 서버 정책과 Unity 표시 계약 개발 및 최초 앱 빌드. | 새 스타터는 신규 계정만. 충전 간격 변경은 기존 anchor에 과거 시간을 새 간격으로 계산할 수 있으므로 전환 기준 시각 필요. 기존 라운드는 저장된 투입값 유지. |
| A Drop 결과 풀 / C 검증 및 정산 구조 | [pools.ts](../src/pools.ts) S3 `result-pools/v1/result_pool_1000.json`, 1,000행 균등 선택. 행은 `setId, order[25], ball, color, symbol`. seed 12345, 기본 physicsVersion fixed-fresh-round-v1. [drop.ts](../src/drop.ts) ISSUED에 풀 해시·순서·예상 결과 저장, 정산은 실제 결과 사용. | 서버 할당과 Unity 물리 결과 보고. S3 풀은 별도 아티팩트, 일반 Config 게시기 미지원. 호환 풀 교체는 앱 빌드가 필요 없지만 물리/볼 매핑 계약 변경은 Unity 검증·배포 필요. 비율 편집기가 아니라 검증된 결과 풀 릴리스로 다룬다. | 캐시 60초 후 새 발급에 적용. 진행 라운드의 순서 유지. 선택 분포는 아래 S3 확인, 실제 정산 분포는 별도 플레이 텔레메트리 필요. |
| A 공격 분기·시설 공격 보상 및 가방 레이드 | [raid.json](../config/dev/raid.json) `attackWeight=5000`(50%), 티켓 1, 공격 기본 적격 비용 10×배수 10=100 YP(방패 차단 시 0). 보상 가방 5개, 당첨 3개, 선택 3개, 당첨 100~300 YP 균등, 총 상한 900 YP, 당첨당 CP 1. 기본 봇 방패 0, 상한 3. | 서버 [bonus.ts](../src/bonus.ts), S3/DEV 게시 가능. 가방 수·선택 수 등은 현재 앱 표현 호환 범위 검증 필요. 티켓 1장 및 방패 1개로 전체 차단은 고정. | 개시 시 적격 비용, 배수, 가방 배치·규칙을 저장. 캐시 이후 시작한 오퍼레이션에 반영, 진행 중인 공격/레이드와 완료 영수증 유지. |
| C 실제 유저 공격·지갑 레이드 | [bonus.ts](../src/bonus.ts), [player-wallet-raid.ts](../src/player-wallet-raid.ts). 공격 재대상 쿨다운 1시간, 지갑 레이드 쿨다운 1시간, 최소 대상 100 YP, 보호 50%, 가방 BPS 기본 [0,2000,1000,0,0]은 `PLAYER_RAID_BAG_WEIGHTS_BPS` Lambda 환경. 봇의 오프라인 지갑 레이드 정책과 별개. | 서버. S3 Game Config 없음. 가방 가중치 변경은 인프라 환경 업데이트, 상수 원격화는 서버 개발. 기존 응답 범위 내 앱 빌드 없음. | 신규 게임 요청과 Lambda 환경 전환 이후. 기존 가방 배치·영수증 유지. 대상 현재 잔액 제약은 정산 시 적용. |
| C 피해 및 친구 수리 | [world-config.ts](../src/world-config.ts), [friend-help.ts](../src/friend-help.ts). 수리 기본 가격은 기준 업그레이드 비용의 절반 올림, 현재 5 YP. 도움 1회/피해 사이클, Clover 5 및 4시간당 1 회복. 할인 밴드 1/2/3–5/6–10/11–15/16–20/21–25/26–30%에 확률 1/1/45/30/13/6/3/1%, 밴드 내 균등. 도우미 에너지=할인율 숫자. 절감액은 내림 후 최소 1·수리비 이하. | 서버가 지급/할인/복구 판정. 가격 기초만 월드 S3에 연동. 나머지는 서버 개발 필요, 현재 계약 유지 시 앱 빌드 없음. | 기존 피해 및 저장된 `savedYP` 유지, 남은 수리비는 최신 가격과 저장 절감액을 반영할 수 있음. 기존 Clover anchor 전환 기준 필요. |
| A 봇 역할·방패 회복·오프라인 경제 | [bots.json](../config/dev/bots.json), [bots-config.ts](../src/bots-config.ts), [incoming-raid.ts](../src/incoming-raid.ts). 저장소판 봇 10개, 공격 `player_1001`만, 방어 10개, 방패 6시간당 1·최대 3, 차감 1. Incoming 활성, 평균 2.5/최대 3 설정은 일반 스케줄 경로. DEV offlinePolicy는 5분~24시간, 쿨다운 0, 일 한도 null, ATTACK:RAID 1:1, 지갑 레이드 ON, 보호 50%, 최소 100 YP, 가방 [2000,2000,1000,0,0] BPS. | 서버 S3 별도 스키마/로더. DEV Live BO 봇 설정에서 프로필과 지원 정책을 검증·게시·복원한다. 최초 프로필 변경 게시에는 호환 서버와 클라이언트가 필요하다. 초기 로딩 실패 시 incoming OFF/회복 3h 기본값, warm 실패 시 마지막 유효값 유지. | 60초 캐시 후 API 또는 worker tick. 기존 방패와 타임스탬프 보존, 새 간격은 누적 경과에 적용. 이미 기록된 활동·피해는 유지. |
| C 봇 생성·성장 및 스케줄 | [raid-bots.ts](../src/raid-bots.ts), [balance.ts](../src/balance.ts), [player-activity.ts](../src/player-activity.ts), [infra/generate.py](../infra/generate.py). 월드/마을/프로필 키로 상태 생성, 신규 초기 시설 [1,1,1,1,1]과 기본 방패 0은 raid S3, 기존 봇 상태 유지. 기존 10개 ID 유지, 신규 프로필은 자동 발급 ID를 사용한다. 신규 방어 봇 상태는 상대 선택 시 저장한다. 재생 상한 3 코드 고정. 독립 봇 성장/개별 경제 시뮬레이션은 D. 오프라인 표시 5분/비활성 24시간. DEV EventBridge 기본 15분은 infra 생성 시 JSON 값을 읽으며, 비DEV 템플릿 5분. | 기존 신규 생성 초기값은 A, 생성·보관·성장 정책은 서버 개발 필요. 물리 worker cadence 변경은 S3와 별도로 인프라 변경, 앱 빌드 없음. | 신규 봇 초기값은 다음 생성부터, 기존 봇 레벨 그대로. `offlinePolicy.scheduleMinutes`만 바꾸면 worker 내부 슬롯 산정과 실제 EventBridge 간격이 어긋날 수 있다. |

## 빙고, 미션 및 기타

| 분류·항목 | 현재 값과 저장 구조 | 결정권, S3, 수정 및 재빌드 | 기존 유저·세션 및 반영 시점 |
|---|---|---|---|
| A 빙고 미션·보상 | [bingo.json](../config/dev/bingo.json) 3×3, 순서 Play/RedMatch/BlueMatch/Multiplier/Attack/Upgrade/JourneyChest/Jackpot/Raid, 각 1회, Multiplier 문턱 2. 1줄 YP 300, 3줄 Energy 30, 5줄 Journey Chest 1, 8줄 Bingo Box 1(Gold/YP 100 + Energy 10 + Clover 1 + CP 1). 마지막 상자는 구성품을 지급하며 Clover는 저장 상한 5에 맞춰 실제 지급량이 제한된다. | 서버 [bingo-config.ts](../src/bingo-config.ts), [bingo.ts](../src/bingo.ts), [drop.ts](../src/drop.ts). S3/DEV 게시. 등록 이벤트·아이콘 범위 내 앱 빌드 없음. Drop의 Multiplier 이벤트 입력은 결과 배율이 아니라 투입 에너지. | 저장된 일일 보드는 Config 스냅샷 유지. 새 보드는 캐시 이후 해당 UTC 일자의 최초 상태 생성 시, 현지 기준 Dubai 04:00 일자 전환. 획득한 권리 및 미수령 상태는 다음 날에도 유지. |
| C/D 미션 확장 | [bingo-config.ts](../src/bingo-config.ts), [bingo.ts](../src/bingo.ts). 기존 이벤트 열거형, 9칸/8줄 및 UTC 일일 정책은 코드 구조. 별도 범용 미션 스케줄·세그먼트·신규 이벤트 관리 UI는 D. | 서버 이벤트/스키마 개발. 새 아이콘·표시 경로 필요 시 Unity 빌드. | 기존 보드 및 미수령 권리 유지, 새 기간부터 전환. |
| B 로컬 광고 설정 | U/ Core/HyperBase/RemoteConfig/RemoteConfigManager.cs와 Core/Configuration/AdConfig.asset의 로컬 설정. 퍼즐 경제 및 일일 퍼즐 설정은 제거됐다. | FetchAndActivateAsync는 Unity 로컬 초기화 경로. | 새 앱 세션부터. |
| C 알림·활동 | [Notifications](15-notification-hub.md), [notifications.json](../config/dev/notifications.json), [activity-policy.ts](../src/activity-policy.ts). 에너지 완료는 기기 예약, 공격·레이드·친구 추월·운영 메시지는 FCM 대상. | DEV Push 설정의 초기값은 Lambda 설정. 배포 후 Live BO의 Push 정책 행 변경은 Router·Worker가 읽으며 Game Config Publish는 불필요. | 다음 Router·Worker 배치부터. 이미 예약된 로컬 알림은 앱에서 취소 또는 갱신. |
| C 운영 보상 발송 | DEV LiveOps **보상 발송**. 지갑과 수령권은 [Player Lambda](../src/reward-distribution.ts)와 PlayerTable이 관리한다. | 발송 시 특정 유저의 Energy 수령권과 발송 이력을 생성한다. Unity Activity에서 Claim하면 지갑과 수령 기록을 같은 트랜잭션에서 갱신한다. 호환 Player Lambda·API route와 Unity 빌드가 필요하다. | 즉시 수령 가능하며 만료는 서버 UTC 기준이다. 자연 충전 상한을 넘어 보유할 수 있다. 만료된 Activity 조회용 항목은 TTL로 정리하고 발송·수령 이력은 별도 보관한다. 이 항목은 저장소 구현 기준이며 AWS 배포 상태는 별도 확인한다. |
| E 실결제·광고·전송 서비스 | U/`Core/HyperBase/Monetization/`, [notification-apns.ts](../src/notification-apns.ts), [Ops README](../../yalla-ops/README.md). 앱 상점 연결 코드/플래그와 실제 SKU 가격·가용성, 광고 서비스의 인벤토리, APNs/Telegram의 전달은 권한이 다르다. 활성 판매가/광고 캠페인은 본 조사에서 실측하지 않았다. | 스토어·광고 사업자·Apple·Telegram이 해당 외부 정책 결정. 서비스 콘솔, 앱 플래그나 SDK 계약 변경은 별도 배포. S3 Game Config 대상 아님. | 외부 사업자 가시화와 클라이언트 조회 주기에 따름. 이미 지급된 게임 자산과 구매 기록 유지. |

## 기존 배포·검증 재사용

- [game-config.ts](../src/game-config.ts)의 엄격한 Zod envelope(`schemaVersion:1, environment, version, data`), SHA-256, S3 객체 크기 제한 1MB 및 60초 캐시를 공유한다. 일반 Config 오류·누락은 503으로 표면화한다. 봇은 별도 스키마로 100KB 제한과 마지막 유효값 전략을 쓴다.
- [publish_game_config.py](../scripts/publish_game_config.py)는 DEV 8종, 빌드된 `dist/game-config.js`로 검증, 신규 `If-None-Match:*`, 교체 `If-Match`(현재 ETag) 및 JSON version 변경, 교체 전 version/hash가 붙은 history 보관, AES256 및 version 메타데이터 사용. 봇·풀·알림은 적용 대상 밖이다. 운영 도구에서는 게시를 실행하지 않는 검증 단계와 조건부 게시 단계를 분리해 공용화할 수 있다.
- 월드 3종은 동일 `releaseId`, 각 파일의 SHA를 합친 catalog revision, 아트·보상 교차 검증을 사용한다. 현재 개별 객체 교체와 독립 캐시 때문에 세 파일 `releaseId`를 순차 교체하면 소비자가 일시적으로 불일치 상태를 볼 수 있다. 동일 releaseId 상태에서 다중 변경하면 의도하지 않은 혼합 카탈로그를 볼 수 있다. 다중 객체 변경에는 immutable release와 manifest 포인터 한 번의 조건부 교체, 또는 검증된 세트 활성화가 필요하다.
- [world-activation.md](world-activation.md), [sync_world_playability.py](../scripts/sync_world_playability.py), [verify_myshelter_activation.py](../scripts/verify_myshelter_activation.py), [publish_myshelter_content.py](../scripts/publish_myshelter_content.py)를 재사용할 수 있다. 활성화는 서버 키 확인 외에 지원 Player별 Addressables 게시 증빙이 필요하다. 활성화 검증의 실제 원격 콘텐츠 검수는 이 조사와 별개다.
- `yalla-ops`의 [handler.py](../../yalla-ops/handler.py)는 웹훅 secret + 관리자 private chat 제한, `/botstats`, `/raids`, `/shields`, `/health`, `/keys` 및 DEV 활동 알림을 담당한다. Config S3는 읽기용, PlayerTable stream 전달 claim은 별도. [deploy.sh](../../yalla-ops/deploy.sh)는 기존 DEV Lambda 패키지·stream 설정용이며 독립적인 Config 게시 도구가 아니다. 조회·알림에 기존 경로를 활용할 수 있고 게시 권한은 별도의 운영 API 역할을 두는 편이 적합하다.

## 구현 순서 제안

1. **읽기 전용 인벤토리.** 기존 repo 안에서 환경별 deployed revision/hash/ETag와 Git 초안, 스키마·현재 반영 경로를 조회한다. 적용 로그 및 클라이언트 표시 버전을 배포 버전과 연결한다.
2. **기존 Config 편집과 게시.** Journey, Jackpot, 기존 코스튬 SKU 가격부터 스키마 검증, 변경 diff, 영향 미리보기, 승인, ETag 동시 수정 방지, history·감사 기록과 롤백을 제공한다. 이후 Collection/Bingo는 스냅샷·진행치 시뮬레이션, raid/bots는 테스트 계정 및 기존 오퍼레이션 보존 확인을 추가한다.
3. **월드와 풀 게시.** 월드 묶음의 원자적 활성화와 Addressables 호환 증빙, Drop 풀의 분포 프리뷰·동일 physicsVersion 재생 검증을 추가한다. 월드 가격 단일 수정은 기존 revision 보호를 계승한다.
4. **서버 상수 이전.** 에너지, Drop 요율, 친구 수리, 실제 유저 지갑 레이드·활동 정책을 순서대로 이전한다. 발급 시 스냅샷, 레거시 레코드 기본값, 충전 anchor 전환 시각 및 경제 멱등성을 정의한다.
5. **Unity 카탈로그 이전과 신규 기능.** 코스튬 UI 카탈로그 및 필요한 표시 정책 계약을 배포하고 지원 Player별 fallback을 검증한다. 캠페인·범용 미션·신규 경제/상품은 별도 제품 결정 이후 구현한다.

## 검증 범위

로컬 `dist` 파서로 8개 일반 Config 및 봇 스키마를 읽었고, 월드 교차 검증과 `sync_world_playability.py --check`에서 100개 중 15개 playable을 확인했다. `dist`는 기존 산출물을 사용했다. 조사 중 앱 실행·빌드, Lambda 배포, S3 쓰기, IAM 및 유저 데이터 변경은 수행하지 않았다.

### DEV AWS 읽기 전용 확인

기본 Sandbox에서는 STS 연결 오류가 발생했다. Sandbox 외부에서 기존 `yalla-dev` 프로필로 계정과 `ap-south-1` S3를 조회했다. 일반 Config 8종은 저장소와 바이트까지 일치했고, 봇은 바이트가 달랐으나 파싱한 JSON은 일치했다.

| 객체 (`game-config/dev/v1/`) | 배포 버전 | SHA-256 |
|---|---|---|
| world.json | world-v2 | `3ba30715236bae252a8478199abfc8d1e5832fff21136d76c444266f715d97b2` |
| world-buildings.json | world-buildings-v2 | `e8f7a6eef6422937b72c17e76c229a8ce872ea537509f90c60e61d293bd00a52` |
| world-rewards.json | world-rewards-v2 | `8591ac2965050d108cb3d8794c5b5b4c92e0a316c6c6d807dca4100ccbfa13ea` |
| collection.json | collection-v1 | `027129bb8b36427d4c4de83e18466957f7390a5f367cc2f7a25d3b15f4d594a3` |
| journey.json | journey-v2 | `e11d663d498f7174887b0fbf8a04fbf274f67d1dff7433903e84fe1e0da91d36` |
| jackpot.json | jackpot-v1 | `0b67b4436ceb8fd65424629a7d47708685b0085be847afc6a73b3fa2818fdc87` |
| raid.json | raid-v4 | `ad385e579e0f5f57de2a24fe5cdda05e08dacaac23ca7e602cc969079a08dfb0` |
| bingo.json | bingo-v1 | `d766224789bb4cc93001baa7fa5f1f6470d8a137b02c673509570722da91fec7` |
| bots.json | 1 | `afacaaf5bdf5a6269192b354ecdb72903141a6f002542fa94ed1a11334cc9d35` |

S3 결과 풀 1,000행의 기대 색상 비율은 RED 47.8%, BLUE 46.2%, GOLD 6.0%다. 기대 심볼 비율은 Y 8.2%, A 20.2%, L 20.5%, Star 27.8%, Crown 7.6%, Camel 15.7%다. 실제 플레이 정산의 관측값은 여기서 산출하지 않았다. 풀 SHA-256은 `9b9e957b83ccf2151a1ee4a8838a9dc81874e5157f9f58761432f9ce8c47fa68`다.

배포된 DEV Player Lambda의 설정 버킷 및 환경이 위 S3 경로와 연결됨을 확인했다. 결과 풀 prefix는 `result-pools/v1/`, physicsVersion은 `fixed-fresh-round-v1`, 지갑 레이드 가방 가중치는 `0,2000,1000,0,0`이다. Player와 Incoming Raid Lambda 활동 환경값은 24시간/50건/30일이며, Incoming Raid EventBridge 규칙은 ENABLED, 15분 간격이다. Notification Router의 당시 환경 JSON은 조사 시점의 저장소와 일치했다. 2026-12-03 재조회 결과와 FCM 구현 차이는 [Push Notification](15-notification-hub.md)에 있다. 이 조회는 Lambda 환경과 배포된 Config를 검증한 것으로, 실행 아티팩트와 로컬 소스의 바이트 일치 또는 실제 유저별 정산은 확인 범위에 포함되지 않는다. Staging/Prod 및 외부 사업자 값은 실측하지 않았다.

결과 풀 및 Game Config 버킷의 S3 Versioning 조회에서 상태값이 반환되지 않았다. 현재 게시기의 별도 history 객체가 교체 전 본문을 보관하므로, 복구 설계에서는 버킷 VersionId를 전제로 삼지 않는다.
