# High Multiplier STEP 1–5 DEV 활성화 결과

2026-12-09 21:06 Asia/Dubai에 Drop, Jackpot, Attack, Raid의 **x1·x3·x5·x10**을 DEV에 게시했다. 최대 활성 배수는 **x10**이다. x2와 x10 초과 단계는 비활성 상태이며, 서버와 Unity의 내부 지원 범위는 x1,000까지다. PROD와 DB 스키마·데이터에는 배포 작업으로 인한 변경을 적용하지 않았다.

## 활성 DEV 설정

| Config 필드 | 배포값 |
|---|---|
| `journey.data.dropMultipliers` | 최대 10, 활성 `[1, 3, 5, 10]` |
| `jackpot.data.multipliers` | 최대 10, 활성 `[1, 3, 5, 10]` |
| `raid.data.attackWorldReward` | 월드 총 건설비의 **0.5%** (`baseBps=50`), 방패 차단 시 기본 보상의 **10%** (`blockedBps=1000`), 최대 10과 활성 `[1, 3, 5, 10]` |
| `raid.data.raidWorldReward` | 월드 총 건설비의 **2%** (`balanceRateBps=200`), 가방 보상률 **10%·20%·20%·0%·0%** (`[1000, 2000, 2000, 0, 0]` BPS), 3개 선택 |
| `raid.data.raidMultipliers` | 최대 10, 활성 `[1, 3, 5, 10]` |

BO의 DEV 게시 한도는 x10이다. 게시 전후 경제 릴리스를 비교해 위 다섯 필드만 변경된 것을 확인했다. 1,000행 Drop 결과 풀과 독립 Bingo 설정도 이전과 바이트 단위로 일치했다. [BO 검증](../../yalla-ops/liveops/configs.ts) · [LiveOps 운영 기준](liveops-manager-inventory.md)

## 정산 규칙과 사례

| 콘텐츠 | 적용 규칙 |
|---|---|
| Drop | 선택 배수만큼 에너지를 차감한다. 즉시 YP는 `10 × 결과 배율(불일치 1 / 일반 일치 2 / Gold 일치 8) × 플레이 배율`이다. |
| YALLA | 실제 Y/A/L 수량을 누적하고 `min(Y, floor(A/2), floor(L/2))`만큼 공용 티켓을 만든다. 다섯 줄 화면의 표시 한도 Y 5·A 10·L 10을 넘는 수량도 서버에 보존한다. 신규 배정은 Attack·Raid 50:50이다. 소비 시 첫 이벤트 유형으로 미니게임을 한 번 실행하고, 사용 장수만큼 대기열 앞에서 차감한다. 예를 들어 `Attack, Raid, Raid, Attack, Raid`에서 x3을 사용하면 Attack 한 번을 실행하고 `Attack, Raid`가 남는다. |
| Jackpot | Crown 3개당 티켓 1장을 발급하고 나머지 Crown을 보존한다. 룰렛 한 번의 당첨 YP에 사용 티켓 수를 곱한다. 보상 100·250·500·1,000·2,500·5,000 YP와 확률 35%·25%·18%·12%·8%·2%를 유지했다. |
| Attack | 시작 시 공격자 월드의 시설 5개 × 업그레이드 4단계 비용과 설정을 고정한다. 성공액은 `총 건설비 × 0.5% × 사용 티켓 수`, 차단액은 그 값의 10%다. 최종 지급 시 한 번 내림한다. 시설 피해 또는 방패 소진은 한 번이다. |
| Raid | 실제 유저와 가상 봇에 같은 공격자 월드 기준 가방을 적용한다. `floor(총 건설비 × 2%)`에 가방별 비율을 곱해 가방 금액을 각각 내림하고, 선택한 3개 합계에 사용 티켓 수를 곱한다. 실제 유저의 차감은 기존 x1 약탈 산식과 잔고 보호 규칙을 적용하며 공격자 지급액 이내로 제한한다. 차감으로 충당되지 않은 차액은 시스템에서 지급한다. 가상 봇은 전액 시스템 발행이다. 코스튬 포인트와 오프라인 봇 정책은 기존 규칙을 적용한다. |

Raid 영수증은 `defenderDebitedYP`, `systemMintedYP`, `attackerCreditedYP`, `burnedYP`를 구분한다. 공격자 지급액은 피해자 차감과 시스템 발행의 합이다. 기존 오프라인 봇 약탈은 유저 차감액을 소각으로 기록한다. [YALLA·Drop 정산](../src/drop-economy.ts) · [Jackpot·Attack·Raid 정산](../src/bonus.ts) · [오프라인 Raid 정산](../src/incoming-raid.ts)

| 예시 | x1 | x10 |
|---|---:|---:|
| Dunes Attack 성공 / 차단 · 총 건설비 4,250 YP | 21 / 2 YP | 212 / 21 YP |
| Dunes Raid의 보상 가방 3개 선택 · 기준 잔고 85 YP, 가방 8·17·17 YP | 42 YP | 420 YP |
| Rose Dunes Attack 성공 / 차단 · 총 건설비 54,575 YP | 272 / 27 YP | 2,728 / 272 YP |

## 검증 결과

| 점검 | 결과 |
|---|---|
| 백엔드 통합 테스트 | 타입 검사 통과. **400개 통과, 1개 건너뜀.** 실제 유저·봇 Raid의 x1~x1,000, 잔고 부족·보호, 혼합 YALLA 대기열과 배치 경계, 중복 지급, 재접속, 누적 지갑 한도 검증. |
| 게시 설정으로 x10 Drop 재현 | Gold 일치 기본 보상 800 YP. Star 진행도 4에서 에너지 6·거리 상자 2개. Camel 진행도 4와 방패 3개에서 초과 환급 에너지 6·거리 상자 5개. Crown 진행도 2에서 Jackpot 티켓 4장·거리 상자 4개. |
| Bingo | 기존 활성 보상 설정 유지. x10 정산 2건으로 배율 미션 완료를 로컬에서 재현. |
| Unity | iOS 개발 정의 C# 컴파일 및 신·구 영수증 역직렬화, 배수 선택 조건 검증. |
| BO | Drop·Jackpot·Attack·Raid 배수 게시 검증 4건 통과. |
| DEV 배포 | CloudFormation 스택 업데이트 완료. Lambda 6개의 패키지 해시와 Jackpot 취소 라우트를 확인. 활성 릴리스 재조회, 이전 릴리스 백업 일치, DEV API 비인증 응답 401 확인. |

x10 Drop 재현은 반복 Journey Box가 활성이고 수령 대기 상자가 없는 조건이다. Unity 기기 플레이와 인증된 DEV 라운드 실측은 남아 있다. [Drop 통합 테스트](../tests/drop.test.ts) · [보너스 통합 테스트](../tests/bonus.test.ts) · [Unity DEV 연결](../../YallaJourney/Assets/YallaDrop/Core/Backend/UnityBackendTransport.cs)

## 배포 식별자와 롤백

| 항목 | 값 |
|---|---|
| CloudFormation 스택 | `yalla-dev-bundle1` · `ap-south-1` |
| 활성 경제 릴리스 | `96cb2208-9896-4fcd-9f79-36210f1b7672` |
| 활성 경제 리비전 SHA-256 | `468470b809b62f62403b1e65aa77f28e8653bfa8aeb940af0f5e8e48cd27da3f` |
| 활성 객체 | `game-config/dev/v1/economy-release.json` |
| 이전 릴리스 | `f2bd5574-d4e0-4e10-8b05-22706c68897e` |
| BO 롤백 백업 SHA-256 | `0f0ed604b91f960590a70406ffc716c9664fb055c32a18fa13df2d4414aa7e24` |

이전 릴리스 원문은 BO 이력에 보관했다. 경제 설정 롤백은 해당 백업을 사용하고, 고배율 영수증과 티켓 진행 상태를 읽을 수 있는 서버 런타임을 유지한다. [DEV BO 게시·복원 절차](../../yalla-ops/README.md#dev-liveops)

## 기기 검수와 운영 관찰 항목

- 최신 Unity DEV 빌드에서 x1·x3·x5·x10 표시와 선택, x2 비활성화, 고배율 진행 중 재접속을 확인한다. 구버전 앱의 x2 요청은 서버가 거부하며, 구버전 앱은 이미 발급된 x5·x10 Drop을 복구할 수 없다.
- Raid는 피해자 잔고가 달라도 같은 공격자 월드와 가방 결과에서 지급액이 같은지 확인한다. 발행·차감·소각을 분리 집계한다. 건설비가 낮은 월드에서는 가방별 내림으로 0 YP가 나올 수 있다.
- Jackpot 일괄 추첨은 티켓당 기대값 **607.5 YP**를 유지한다. 같은 티켓 10장을 쓸 때 x10 단일 추첨의 지급 표준편차는 개별 10회 추첨 합계의 약 **3.16배**다. 고액 지급 빈도와 지갑 한도 도달률을 함께 본다.
