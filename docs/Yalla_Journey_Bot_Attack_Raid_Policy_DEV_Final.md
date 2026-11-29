# 봇 ATTACK·RAID 운영 기준

## 현재 구현

dev 정책은 `config/dev/bots.json`이 기준이며 봇 10개를 정의한다. 플레이어가 봇을 대상으로 하는 보너스 ATTACK·RAID와, 서버가 오프라인 플레이어를 대상으로 실행하는 봇 행동은 각각 별도 정산 흐름이다.

| 경로 | 정산 동작 |
|---|---|
| 플레이어 → 봇 | 기존 보너스 ATTACK·가방 RAID. 보너스 티켓과 선택 결과는 서버가 정산한다. |
| 봇 → 플레이어 ATTACK | 방패가 있으면 1개를 소모한다. 방패가 없으면 대상 Village의 건물 레벨을 낮추고 피해 상태를 기록한다. 소유자 수리 비용은 잃은 단계의 업그레이드 비용 50%를 올림한다. |
| 봇 → 플레이어 RAID | 보호·최소 잔액 조건을 충족한 대상의 실제 YP 지갑을 정산한다. 설정은 최소 100 YP, 보호 잔액 50%, 주머니 가중치 20%·20%·10%·0%·0%다. 서로 다른 주머니 세 개를 선택하고 현재 잔액 기준 보호 한도를 적용한다. |

## dev 스케줄과 운영

- `offlinePolicy`를 사용하는 작업은 15분 슬롯마다 ATTACK 또는 RAID를 선택한다. 현재 가중치는 1:1이다. 대상은 마지막 활동 이후 5분 초과~24시간 이하인 플레이어다. 이 정책의 유저별 쿨다운은 0분이고 일일 상한은 없다.
- 예약 슬롯당 확정 결과를 최대 한 번 기록한다. 후보가 없으면 해당 슬롯을 건너뛴다. `incomingRaid`의 기존 빈도 설정과 `offlinePolicy`의 슬롯 방식을 구분한다.
- 서버 구현은 `src/incoming-raid.ts`, `src/incoming-wallet-raid.ts`, `src/raid-bots.ts`, `src/bonus.ts`를 확인한다. 설정 스키마는 `src/bots-config.ts`, EventBridge 규칙 생성은 `infra/generate.py`가 기준이다. 사설 Game Config 게시 경로는 `game-config/dev/v1/bots.json`이다.
- 확정된 공격·약탈은 게임 내 Activity와 dev Telegram 운영 알림에서 확인한다. Telegram은 `/botstats`, `/bots`, `/raids`, `/shields`를 제공한다. 알림 배달과 게임 정산은 별개다. [Telegram 운영 도구](https://github.com/mobi8/yalla-ops)

## 검증 상태

기존 dev 격리 검수에서 ATTACK 피해와 수리, 봇 지갑 RAID 정산을 확인했다. 현재 배포 설정을 다시 조회하거나 실제 iPhone에서 피해 표시·Activity·알림을 재검증하지 않았다. 프로덕션 봇 정책은 이 dev 기준과 별도로 관리한다.
