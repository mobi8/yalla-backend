# Distance Ranking and Activity

Both routes use the existing Cognito access token. Ranking and sent-gift history accept a page size of 1–50 (ranking defaults to 20; sent gifts to 50). Activity defaults to the configured feed cap. These reads use an opaque `cursor`. A cursor belongs to its board or owner. Refresh the list if a current-period cursor expires at rollover.

| Route | Response |
|---|---|
| `GET /ranking/distance?scope=total` | Distances, server nicknames, avatar IDs, ranks, participant count, caller's rank and distance, current period distance, and `nextCursor`. |
| `GET /ranking/distance?scope=period` | The same ranking for the current UTC period. Provide `periodStart` in ISO 8601 at an exact boundary to query a retained period. A player with no qualifying round is unranked for that period. |
| `GET /players/me/activity` | Caller-only combat, Village HELP, costume gifts and gift-thanks events within the configured Activity display window. Includes event ID, timestamp and participant details. |
| `GET /players/me/activity?scope=sent-gifts` | Caller-only sent costume history from committed gift receipts, including older sends outside the Activity window. Returns gift item, recipient, timestamp and `nextCursor`. |

## Welcome Box와 거리 상자 진행

DEV 저장소 기본값은 [journey.json](../config/dev/journey.json)의 `distanceBoxes`에 있다. 누적 이동 거리는 순위와 기존 진행 기록에 사용한다. 거리 상자에는 현재 단계에 활성화된 상자의 필요 이동 거리와 별도 진행도를 사용한다.

| 상자 | 기본 조건 | 보상 확정 및 수령 |
|---|---|---|
| Welcome Box | 5m, 1회, 신규 계정, 우선순위 1 | `camel_glasses_gold` 1개, 10,000 BPS. TRY IT ON!에서 보유 수량을 지급한다. COSTUME의 보유 탭에서 직접 장착할 수 있다. |
| Journey Box | 300m마다 반복 | 기존 Journey 가중치·보상표를 사용하고 정산과 함께 지급한다. |
| Special Box | 기본 비활성, 초기 지급 단계 없음 | 임시 보상은 별도 보상표의 `camel_hat_star_cap` 1개, 10,000 BPS다. 활성화한 후 거리 상자 규칙을 지정한다. 기존 상자 아트와 GET을 사용한다. |

- 동일 계정에는 우선순위 숫자가 가장 작은 미완료 1회성 단계 하나가 진행된다. 필요 거리를 충족한 정산은 수령권과 당첨 보상을 확정한다. 이후 수령 완료까지 다음 단계에 거리를 쌓지 않는다. 해당 라운드의 초과 거리는 누적 이동 거리에는 전부 반영한다. 수령 이후 진행하지 않았던 다음 단계는 0m에서 시작한다. 먼저 진행했던 단계나 기존 반복 상자가 다시 활성화되면 보존된 진행도를 이어간다.
- 한 라운드가 5m와 300m를 모두 넘더라도 Welcome 단계에서는 Welcome만 확정한다. 반복 단계에서는 한 라운드가 여러 간격을 넘으면 각 간격에 기존 Journey 보상을 적용하고 남은 거리를 이월한다. 기본 Drop에서 가장 작은 이동 거리가 5m이므로 취소되지 않고 정산된 첫 플레이가 Welcome의 5m 조건을 충족한다.
- 가입 트랜잭션이 서버에 Welcome 자격을 기록한다. 이 기록이 없는 계정은 기존 300m 진행도를 이어간다. 서버 주도 `JOURNEY#CHESTS`에 진행도, 확정 수령권, 지급 ID를 기록한다. 운영 중 조건을 수정하거나 삭제한 후 복원할 때 같은 단계에는 같은 ID를 사용한다. 발급된 라운드는 저장된 Config를 사용하고, 비활성화·삭제·롤백 전에 확정된 상자는 계속 수령할 수 있다.
- `GET /drop/sessions/active`와 라운드 API는 `activeDistanceBox`와 `pendingDistanceBoxes`를 반환한다. `POST /drop/chests/claim`에 확정 수령권의 `id`를 보내면 재고, 수령 기록 및 Welcome 동선의 COSTUME 단계를 원자적으로 저장한다. 동일 수령권을 재요청하면 지급을 반복하지 않고 저장된 영수증을 반환한다.
- Welcome 대상 계정은 최초 입장 때 Daily Gifts와 ACTIVITY의 자동 표시를 건너뛴다. COSTUME 화면을 닫으면 같은 상자 API에 `action: "welcome-costume-closed"`를 보낸다. 이 단계부터 첫 출석 보상을 지급하고, 출석 영수증 ACK가 동선을 완료한다. 미확인 첫 출석 영수증은 날짜가 바뀌어도 먼저 복원한다. 기존 방식으로 Welcome을 수령한 계정은 기존 입장 정책을 유지한다.
- `GET /players/me/activity`의 첫 페이지가 비어 있고 Welcome 대상 계정이 아직 보상을 수령하지 않았다면 `showWelcomeBanner: true`를 반환한다. 수령 후에는 활동 내역 유무와 상관없이 표시 조건이 종료된다.
- DEV에서는 Auth·Player 런타임, API Gateway의 JWT 적용 수령 경로, Unity Player 및 해당 Player용 Addressables 콘텐츠가 필요하다. 이번 최초 동선 수정 범위는 Player Lambda와 Unity Player다. 수령·출석 API 기존 경로와 활성 `journey` 설정을 사용한다. 기존 계정은 이관 없이 유지된다. 릴리스 후 만든 신규 테스트 계정과 변경 전 계정으로 각각 검증한다.

The sparse `JourneyRead` GSI indexes the existing authoritative items. The total board uses `PROGRESS.distance` and reads `PROFILE.nickname` when serving a page. Ties are ordered by descending player UUID. Only player partitions with a positive distance for the selected board participate. Zero-distance players are unranked and excluded from counts and pages. Bots do not have player progress records. Period distance is the sum of `reward.distance` from immutable SETTLED rounds in the requested window. A retried result uses the same round item and therefore the same index entry. Index metadata lives on the source items and commits in the same transaction as settlement.

CloudFormation `RankingPeriodDays` sets `RANKING_PERIOD_DAYS` on the Lambda. DEV uses `1`. Periods begin at UTC midnight, with seven-day windows anchored to Monday UTC. Boundaries are inclusive at the start and exclusive at the end. Change the parameter to `7` to aggregate from the same confirmed history. Existing day records remain available as source data. Settled rounds remain the ranking source. Activity feed entries use their display and retention policy. Sent-gift history reads the transaction receipts directly.

The period query reads only the indexed settled rounds in the requested window and reuses a five-second in-process result. Total pages seek by distance and UUID, and count indexed entries for exact rank at read time. Activity pages seek by timestamp and Event ID in the owner's GSI partition. GSI propagation is eventually consistent. The DEV backfill fills missing index metadata on existing items, is safe to repeat, and excludes the documented isolated rollout receipts. Tagged smoke events and wallet RAID MISS are not indexed.

A future notification worker can consume committed receipt stream events, deduplicate by Event ID and resolve the owning player's opted-in device endpoints. Device registration, consent, delivery retries and push credentials are outside these read APIs.
