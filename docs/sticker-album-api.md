# Phase 1 · Sticker Album Backend 계약

현재 독립 앨범 및 새 지급 경로는 [Phase 3 계약](sticker-phase3.md)을 우선한다. 아래의 Companion 완료 보상 및 DEV 미리보기 정책은 기존 Phase 1 스냅샷에 해당한다.

모든 경로는 기존 Player 인증을 사용한다. Drop 및 Bingo 요청에 `X-Yalla-Sticker-Album: 1`을 보내 지원 기능을 알린다. 일반 상자 보상과 Bingo 응답 필드는 기존 계약을 유지한다.

## Companion과 앨범

| 요청 | 응답 |
|---|---|
| `GET /companions` | `{catalogVersion, ownedIds, selectedId, companions}`. Companion 항목은 `id, name, artKey, localizationKey?, active, setId?`를 포함한다. |
| `POST /companions/select` · `{id}` | `{selectedId}`. 미보유는 409 `COMPANION_NOT_OWNED`, 비활성은 409 `COMPANION_INACTIVE`. |
| `GET /sticker-album` | `{catalogVersion, albums, sets}`. 공개 앨범과 공개 세트의 이름·아트·순서·Companion·진행률·완료 기록을 반환한다. |
| `GET /sticker-album/sets/{setId}` | 같은 envelope에 요청한 세트 한 건과 `stickers`를 포함한다. 존재하지 않거나 미공개 세트는 404. |
| `POST /sticker-album/seen` · `{setId, stickerIds}` | `{seen}`에 이번 요청에서 처음 확인한 카드의 ID를 반환한다. 최대 9장, 이미 읽었거나 보유하지 않은 카드는 변경하지 않는다. |

세트는 `collected, required, complete, completion`을 제공한다. 카드의 `quantity, requiredQuantity, duplicates, complete, new, firstAcquiredAt?, seenAt?`는 서버 값이다. `new`는 최초 획득 후 미확인 상태다. 세트 진행률은 `collected / required`이며 현행 DEV 세트 분모는 9종이다. 세트의 완료 기록이 생성되면 이후에도 완료와 수령 Companion을 유지한다.

Starter는 Camel을 지급·선택한다. 기존 계정은 Companion 조회·선택 시 조건부로 초기화하며, 첫 세트 완료가 먼저 도착하면 같은 지급 트랜잭션에서 Camel과 완료 Companion을 기록한다. 기존 Drop `COLLECTION`, `COSTUME` 및 CP 지갑을 그대로 사용한다.

## 반복 Journey Box

1. `POST /drop/sessions/{sessionId}/rounds/{roundId}/result`에서 기존 Journey 재화 확정과 지급을 수행한다. 지원 헤더, 활성 카탈로그, 반복 Journey 보상, 팩 슬롯이 모두 적용되면 실제 카드 ID·팩 리비전·세트 요구량 스냅샷을 같은 커밋에 저장한다.
2. 지원 헤더를 보낸 정산 응답 및 `GET /drop/sessions/{sessionId}/rounds/{roundId}`는 미수령 팩이 있을 때 `journeyStickerPacks`를 제공한다. 항목은 `{packId, revision, boxIndex, cardCount}`다. `boxIndex`는 `round.journeyAward.rewards`의 0부터 시작하는 인덱스다.
3. 기존 Journey 상자 표시 흐름에서 `POST /bingo/chest`에 `{roundId}`를 전송한다. 이 경로가 기존 Bingo 진행 및 라운드의 표시 확인과 함께 스티커를 지급한다. 기존 재화는 정산 때 이미 지급되어 여기서 다시 지급하지 않는다. 한 라운드에 상자가 여러 개 있으면 기존 API와 동일하게 라운드 전체를 한 번에 처리한다.
4. 지원 헤더를 보낸 위 응답에는 기존 Bingo 응답에 `stickerReward`가 추가된다. `sourceId`는 `journey:<roundId>`다. `packs`에는 `packId, revision, boxIndex, stickerIds`, `stickers`에는 `id, setId, added, quantity, new, requiredQuantity, duplicates`, `completions`에는 `setId, companionId, sourceId, completedAt`가 들어 있다.
5. `GET /sticker-album/receipts`는 미수령 `unclaimedJourneyRoundIds`와 지급 후 미표시 `receipts`를 목록별 최대 20건씩 반환한다. 미수령 ID는 동일한 `/bingo/chest`로 수령한다. 결과를 표시한 다음 `POST /sticker-album/receipts/ack`에 `{sourceId}`를 보내고, 남은 결과가 있으면 목록을 다시 조회한다. 카드 NEW 읽음은 별개다.
6. 타임아웃 또는 중복 요청은 기존 확정 결과를 재생한다. 목록의 미수령과 지급 결과가 동시에 보이는 경우 `sourceId` 기준으로 하나만 연출한다. 구형 앱에서 동일 라운드가 확인되면 지원 타입을 응답에 넣지 않고 서버 지급과 복구 영수증을 저장한다.

`POST /drop/chests/claim`은 기존 Welcome/Special 계열에 계속 사용한다. 반복 기본 Journey의 현행 수령 호출은 `/bingo/chest`다. 라운드당 팩 결과 JSON 80,000바이트를 초과하는 구성을 적용하면 서버가 `DROP_JOURNEY_STICKER_PAYLOAD_CAPACITY`로 정산을 거절하고 부분 지급하지 않는다. 실제 활성화 전 배수·거리·슬롯 조합의 최대 정산 크기를 검증해야 한다.

## Welcome 전환

- 기본값으로 기존 `WELCOME → COSTUME → DAILY_GIFTS`와 `{action:"welcome-costume-closed"}`를 유지한다.
- 카탈로그 `enabled`와 `skipWelcomeCostume`이 모두 켜져 있고 지원 헤더가 있으면, Welcome 수령 커밋에서 바로 `DAILY_GIFTS`로 전환한다. 기존 상자의 확정 Costume은 원래 계약에 따라 지급한다.
- 신형 앱에서 이미 `COSTUME`에 머문 계정은 같은 헤더와 `POST /drop/chests/claim`의 `{action:"welcome-companions-ready"}`로 진행한다. 이미 진행된 호출은 현 상태를 돌려준다. 구형 앱의 기존 종료 요청은 계속 허용한다.

## DEV 카탈로그와 운영 제약

`config/dev/sticker-catalog.json`은 일반 GameConfig envelope로 파싱한다. 배포 시 키는 `game-config/<environment>/v1/sticker-catalog.json`이다. 체크인된 초안은 `enabled:false`, `skipWelcomeCostume:false`, `journeyPacks:[]`다. 카탈로그의 공개는 `album.public` 및 `set.public`, 공급은 `set.supplyEnabled`와 `pack.active`로 각각 제어한다.

- 첫 로컬 검증은 SET 01만 공급하며, BRONZE 5장 슬롯은 모두 ★1을 대상으로 한다. ★1 카드 9장은 균등이다. 중복을 허용하고 최소 ★1 보장 한 칸을 둔다.
- SILVER/GOLD/PLATINUM은 8/12/16장과 ★2/★3/★4 보장 한 칸을 가진 비활성 초안이다. 활성화하려면 공급 가능한 대상과 가중치, 보장 슬롯을 함께 설정해야 한다. 전 세트 확률은 확정하지 않았다.
- `journeyPacks`는 `{rewardType:"StickerPack", packId, quantity, chanceBps}` 배열이다. 원래 보상표와 독립적으로 슬롯마다 확률을 판정한다. 팩 수량에는 Drop 투입 배수를 곱하지 않는다. 예를 들어 로컬 fixture는 `enabled:true`와 `[{rewardType:"StickerPack", packId:"bronze", quantity:2, chanceBps:10000}]`를 사용한다.
- `setIds`와 `stickerIds`는 합집합이며 공급이 켜진 세트만 포함한다. 등급 가중치는 ★1~★6 순서, 카드별 기본 가중치는 1이며 0은 후보에서 제외한다. 보장 슬롯을 먼저 뽑아 팩 내 무중복 정책에서도 보장이 충족된다. `introductory`는 운영 분류이며 실제 범위는 해당 팩의 대상 ID가 결정한다.
- 임시 `camel-placeholder`는 공통 논리 키다. Phase 2 Player에서 기존 `Assets/YallaDrop/Features/Costume/Art/Camel/camel_base_256.png` 또는 같은 기존 기본 Camel Sprite에 매핑한다.
- 카드 지급 이후 기존 세트의 ID, 카드 소속·필요 수량, Companion 연결을 변경하지 않는다. 기존 인벤토리는 첫 지급 스냅샷을 유지하고, 완료 레코드는 독립적으로 보존한다. 신규 구성을 만들 때 새 ID를 사용한다. 이전 게시본과의 교차 리비전 검증은 Phase 4 BO에 연결한다. Phase 1 파서는 현재 문서의 내부 무결성을 검증한다.
- 미확인 영수증과 완료 기록은 설정 비활성화 이후도 삭제하지 않는다. 복구·표시 확인 API는 해당 계정의 기존 결과를 계속 처리한다.

백엔드와 Gateway를 배포하고 지원 Unity를 연결하기 전에는 실제 DEV 활성 설정을 바꿀 필요가 없다.
