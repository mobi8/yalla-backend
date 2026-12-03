# YallaDrop Push Notification

## 기존 FCM 도입 당시 DEV 배포 및 검증

- 2026-12-03 DEV Lambda 배포와 Notification Router·Worker 업데이트를 확인했다.
- 백엔드 테스트 254개 통과, 1개 스킵. 백엔드 테스트에 포함된 FCM 테스트 5개가 모두 통과했다.
- 재배포 시 CloudFormation 변경 사항이 없음을 확인했다.

FCM은 기존 DynamoDB Streams, Notification Router, SQS, Notification Worker, DLQ, 30일 발송 이력 및 기기 등록 API를 재사용한다. 운영 메시지 예약에는 EventBridge Scheduler를 사용하며, 예약 메시지도 기존 Push SQS와 DLQ로 처리한다.

Telegram은 별도 Ops Lambda와 Stream 매핑을 사용한다. 공격·레이드와 친구 수리 알림 조건, 테스트 채팅, 전송 멱등 처리는 기존 [Telegram 운영 문서](../../yalla-ops/DEV_TELEGRAM_ALERTS.md)를 따른다.

## Notification Action

| Action | 자동 발송 조건 | 채널 및 초기값 |
| --- | --- | --- |
| ATTACK_HIT | 저장된 수신 공격 영수증의 시설 피해 확정 | FCM 활성 규칙, 지연 0초 |
| ATTACK_BLOCKED | 저장된 수신 공격 영수증의 방패 소비 확정 | FCM 활성 규칙, 지연 0초 |
| RAID_STOLEN | 저장된 수신 지갑 레이드의 양수 YP 약탈 | FCM 활성 규칙, 지연 0초, 최소 1 YP |
| RANK_OVERTAKEN | 정산된 거리 라운드로 같은 순위 집계 기간 중 친구를 추월한 기존 정책 조건 충족 | FCM 활성 규칙, 수신자별 최소 간격 3600초 |
| FRIEND_REPAIR | 수신자의 친구 수리 할인 적용이 확정되어 수신자 수리 영수증이 생성됨 | FCM 비활성 규칙으로 시작 |
| COSTUME_GIFT_RECEIVED | 코스튬 이전이 확정되어 수신자의 받은 선물 활동이 생성됨 | FCM 비활성 규칙으로 시작 |
| OPERATIONS | Live BO에서 AWS Player ID로 즉시 또는 일회 예약 | FCM 비활성 규칙으로 시작 |
| ENERGY_FULL | 서버 저장 스냅샷의 에너지 잔액·충전 기준 시각·최대량에서 계산한 충전 완료 시각 | 기기 내 단일 예약 |

초기 전역 원격 발송 스위치는 꺼져 있다. ENERGY_FULL은 푸시 Worker의 이벤트 스키마에서 제외한다. 기기는 최신 스냅샷에 맞춰 같은 예약 ID를 교체하고, 계정이 바뀌거나 에너지 알림이 불필요해지면 취소한다. 새 앱 첫 실행부터 이전 퍼즐의 daily_reminder, streak_warning ID를 취소하며 iOS 알림 센터에서 해당 전달 항목도 제거한다. 이 코드는 동일 앱 ID로 업데이트된 설치에 적용된다.

친구 수리와 코스튬 선물 푸시는 기존 거래가 커밋한 수신 기록에서만 생성된다. 친구 수리는 영수증에 저장된 닉네임을 사용하고, 코스튬 선물은 보낸 사람의 프로필에서 닉네임을 읽는다. 두 유형 모두 제목과 본문에서 `{actor}`를 사용할 수 있으며, 친구 수리는 `{building}`도 지원한다. 기존 이벤트 ID와 수신 기기별 중복 방지 정책을 사용한다. 이전에 저장한 Live BO 정책은 유지된다.

## 친구 수리·코스튬 선물 알림 배포

로컬 구현 및 검증을 완료했다. 백엔드 테스트는 258개 통과·1개 스킵, Live BO 테스트는 16개 통과했다. 두 유형의 DEV 배포와 실기기 수신 검증은 대기 중이다.

1. DEV에서 기존 Notification 배포 경로로 Router·Worker 코드와 DynamoDB Stream 필터 변경을 반영한다.

   ```sh
   python3 scripts/deploy.py --environment dev --profile yalla-dev --notification-rollout
   ```

2. 최신 Live BO의 **푸시 알림** 메뉴에서 두 유형이 표시되는지 확인한다. 기본 비활성화 상태에서 테스트 기기가 등록된 Player ID로 각 유형을 테스트 발송하고, 이력과 기기 수신을 확인한다.
3. 전역 원격 푸시와 필요한 유형을 활성화한다. 실제 수리 지원과 선물 전송을 각각 완료해 수신자에게만 친구 닉네임이 포함된 메시지가 한 번 도착하는지 확인한다.

이번 변경에는 S3 Game Config Publish나 Unity Player 재빌드가 필요 없다.

## Live BO

DEV LiveOps의 **푸시 알림**에서 전역 및 Action별 발송 여부, 제목·본문, 수신자별 최소 간격, 게임 Action의 전송 지연(최대 900초), 레이드 최소 YP를 저장한다. 공격 시설명이 없을 때 대체 본문을 입력할 수 있다. 게임 이벤트의 템플릿 변수는 {actor}, {building}, {amount}, {rank}다. 에너지 예약은 앱에서 관리하며 BO에 표시한다.

- 테스트는 지정한 DEV Player ID의 등록된 기기에 즉시 발송한다. 게임 Action에는 예시 데이터와 저장된 템플릿을 사용한다. 제목에 [TEST]를 붙이며 전역 스위치와 발송 간격을 건너뛴다.
- 운영 메시지는 요청당 지정 Player ID의 기기에 보낸다. 즉시 발송하거나 브라우저 현지 시간 기준으로 1분 후부터 30일 이내에 예약할 수 있다. 접수된 문구와 시각은 요청에 보관한다. Worker는 실제 발송 시점의 활성 상태와 최소 간격을 적용한다.
- Player ID별 최근 이력 100행을 조회한다. ACCEPTED는 FCM 접수, FAILED는 공급자 오류 또는 발송 전 인증 실패, UNKNOWN은 공급자 접수 여부 미확인, NO_DEVICE는 유효 기기 없음이다. 큐 접수 또는 예약 시각 이후 1시간 넘게 진행되지 않은 요청은 DELIVERY_UNCONFIRMED로 보인다. 재시도 한도를 넘긴 메시지와 Scheduler 전달 실패는 Push DLQ에서 확인한다. FCM 접수와 실제 단말 표시는 별개다.
- 운영자 AWS 권한은 yalla-dev-notification-router에 대한 lambda:InvokeFunction을 사용한다. 쓰기에는 기존 YALLA_LIVEOPS_ALLOW_WRITES=dev가 필요하다.

저장소의 [notifications.json](../config/dev/notifications.json)을 초기값으로 사용한다. BO는 기존 Delivery Table의 단일 정책 행 SYSTEM#PUSH_CONFIG / POLICY를 조건부 갱신한다. 새 Router와 Worker 배치부터 저장값이 적용되며 S3 Game Config Publish는 필요 없다. 배포로 BO 정책을 덮어쓰지 않는다.

## Firebase 및 AWS 설정 결과

| 항목 | 설정 |
| --- | --- |
| Firebase 프로젝트 | `yalla-ball` |
| iOS Bundle ID | `com.yalladrop.game` |
| Cloud Messaging HTTP v1 | 활성화 완료 |
| Firebase Admin SDK 인증 키 | 발급 완료 |
| AWS SSM SecureString | `/yalla/dev/notifications/fcm-service-account` 등록 완료 |
| AWS 리전 | `ap-south-1` |

Android 실기기 검증에는 현재 앱 ID `com.ShapeOfVoid.BallSortPuzzleUnity`와 일치하는 Firebase 앱의 `google-services.json`이 필요하다. [Firebase Unity SDK 설정](https://firebase.google.com/docs/cloud-messaging/unity/get-started)

## Apple Developer 등록 후

1. App ID com.yalladrop.game에서 Push Notifications를 활성화하고 해당 entitlement가 포함된 서명 프로비저닝 프로파일을 준비한다.
2. Apple에서 APNs 인증 키를 발급하고 Firebase Console → 프로젝트 설정 → Cloud Messaging → iOS 앱 구성에 .p8, Key ID, Team ID를 등록한다.
3. Unity iOS에 YALLA_APNS_ENABLED를 추가한다. 배포 서명의 경우 YALLA_APNS_PRODUCTION도 설정하고 서명된 앱의 aps-environment가 프로파일과 맞는지 확인한다. 기존 Firebase Analytics·Crashlytics와 동일한 14.2.0 UPM Messaging 패키지를 사용한다. iOS FirebaseMessaging 제품은 기존 Swift Package Resolver를 통해 연결된다.
4. 실기기에서 알림 권한 승인, FCM 등록, 백그라운드·종료 상태에서 테스트 수신, 게임 Action별 문구와 1회 전달, 에너지 로컬 예약과 레거시 예약 취소를 확인한다. [Firebase Apple 플랫폼 설정](https://firebase.google.com/docs/cloud-messaging/ios/get-started)

이번 배포 대상은 기존 알림 리소스가 있는 DEV다.
