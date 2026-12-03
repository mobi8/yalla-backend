# 친구 시스템

## 구현 상태

- 메인 화면 햄버거 메뉴에서 **Friends**를 연다. 받은 요청 수는 메뉴 배지에 표시한다. **FRIEND**에서 코드 복사·검색, 추천, 요청 보내기·수락·거절·취소, 친구 삭제와 초대 공유를 지원한다.
- **FRIEND RANK**에서 누적 건설 별과 이동 거리의 친구·글로벌 랭킹을 표시한다. 친구 랭킹은 본인과 수락한 실제 유저를 포함한다. 앱은 친구 랭킹을 계정당 5분 캐시하며 멤버십 변경 시 갱신한다. 글로벌 랭킹은 서버 일일 스냅샷을 사용한다. 기존 주간 `/friends/rank`는 호환용으로 제공한다.
- **Village HELP**는 현재 피해 상태의 수리 가능한 건물에 도움을 준다. Clover 1개를 사용해 수리비를 1~30% 낮추며, 피해 주기당 한 번 적용된다. 소유자가 건물을 수리하면 해당 주기가 종료된다.
  도움 목록은 수리 가능한 실제 친구를 페이지 단위로 모두 반환한다. 대상이 없으면 봇 한 마리가 건물 5개 중 피해 건물 3개로 시작한다. 봇 수리는 계정별로 건물당 한 번이며 클로버 1개와 함께 저장된다. 3개를 수리하면 봇은 목록에서 사라진다. 기존 봇 설정에서 `visibleBotCount: 0`은 봇을 비활성화한다.
- **초대**는 iOS 공유 시트와 코드 입력을 지원한다. `invite-web/`에 브라우저 초대 화면과 AASA 경로가 구현돼 있다. 신규 계정의 첫 유효한 초대 출처는 계정 생성 후 24시간 이내에 기록한다. 초대 보상 지급과 스토어 설치를 거치는 자동 초대 코드 전달은 미구현이다.

## API와 운영

친구 API는 Cognito 게스트 인증과 기존 DynamoDB PlayerTable을 사용한다. 정규화한 친구 코드를 고유하게 발급하고, 요청의 정본과 수신·발신·친구 목록을 트랜잭션으로 갱신한다. 요청 전송을 재시도할 때 같은 클라이언트 요청 UUID를 사용한다. 수락·거절·취소·삭제에는 서버가 반환한 관계 요청 UUID를 사용한다.

| 경로 | 용도 |
|---|---|
| `GET /friends/code`, `/friends/search?code=…`, `/friends/suggested` | 코드 및 추천 조회 |
| `POST /friends/requests`, `POST /friends/actions` | 요청과 관계 변경 |
| `GET /friends/requests/incoming`, `/friends/requests/outgoing`, `/friends/count`, `/friends/list` | 보낸·받은 요청, 배지 및 친구 목록 |
| `GET /friends/help`, `/friends/ranking?scope=friends\|global` | 도움 후보와 누적 랭킹 |
| `GET /invites/{code}` | 공개 초대 조회. 코드와 닉네임을 반환 |

클라이언트는 `Assets/YallaDrop/Features/Friends/UI/`와 `Assets/YallaDrop/Features/Shelter/UI/MyShelterScreen.FriendHelp.cs`를 확인한다. 서버는 `src/friends.ts`, `src/friends-store.ts`, `src/friend-help.ts`, `src/friends-ranking.ts`가 기준이다. 웹 초대의 API와 스토어 링크는 `FRIENDS_API_ORIGIN`과 `APP_STORE_URL`을 사용한다.

## 검증 상태

기존 dev 통합 검수에서 코드 조회, 요청·수락·삭제 및 친구 랭킹을 확인했다. 현재 Release 기기에서 친구 화면과 HELP의 종단간 검수 완료 여부는 미확인이다. Personal Team Release에는 Associated Domains가 제외되므로, 친구 초대 Universal Link는 지원 팀의 서명과 초대 도메인 설정을 갖춘 앱에서 별도로 확인한다.
