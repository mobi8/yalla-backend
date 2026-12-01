# ChottuLink · Daily Gifts DEV 배포 기록

**2026-12-01 (두바이) · AWS DEV `ap-south-1`**

## 배포 결과

| 항목 | 확인 결과 |
| --- | --- |
| CloudFormation | `yalla-dev-bundle1`의 변경 세트 `chottulink-daily-gifts-1796109296` 적용 완료. 상태 `UPDATE_COMPLETE`. 실행 중인 Player Lambda와 배포 파일의 해시가 일치하며, 이전 배포 파일은 롤백용으로 보존했다. |
| ChottuLink | 별도 신규 DEV 테스트 계정에서 `POST /friends/invite-link`로 짧은 링크 생성과 재사용을 확인했다. 인증 요청은 HTTP 200, 비인증 요청은 401을 반환했다. |
| Daily Gifts | 보상 확인 후 7일 출석판이 반환됐다. 반복 조회에서 지갑 잔액이 유지됐고, 기존 클라이언트 요청의 응답 형식도 유지됐다. |
| 검증 및 운영 데이터 | API 응답과 CloudWatch 접근 로그를 확인했다. 백엔드 테스트 227개 통과, 1개 건너뜀. 경제 릴리스, Daily Gifts, Referral Rewards, 봇 Config의 배포 전후 버전이 동일했다. Config Publish는 운영자가 직접 진행한다. |

## 키와 iOS 설정

- **Mobile SDK Key**는 Unity의 Git 제외 파일 `UserSettings/YallaChottuLinkMobileKey.txt`에 등록됐다. 새 iOS Export에서 앱의 Info.plist로 반영된다.
- **API Integration Key**는 AWS DEV SSM `/yalla/dev/chottulink/integration-key`에 `SecureString`으로 등록됐다. Lambda에는 파라미터 경로만 설정한다. 키 교체에는 [DEV 키 등록 스크립트](../scripts/register_chottulink_dev_key.py)를 사용한다.
- **도메인과 서명**은 `yalladrop.chottu.link`, Bundle ID `com.yalladrop.game`, iOS 15.6 이상이다. 배포 시 확인한 공개 AASA는 `858X3V5QRJ.com.yalladrop.game`을 포함했다. 새 빌드의 서명 팀이 다르면 대시보드의 Team ID를 갱신하고, App ID와 프로비저닝에서 Associated Domains를 활성화한다. App Store 대상과 fallback도 확인한다. [iOS 빌드 가이드](../../YallaJourney/Documentation/Release/IosReleaseBuild.md#chottulink-친구-초대)

## 다음 빌드에서 확인할 항목

새 iOS 빌드와 실기기 검수는 아직 진행하지 않았다. 일반 공유와 Referral 공유의 iOS 공유창, 설치된 앱에서 링크 열기, 미설치 상태에서 링크 클릭 후 설치·최초 실행 시 친구 코드 전달을 각각 확인한다. Personal Team Export에서는 공유창을 확인할 수 있으며, Universal Link 검증에는 Associated Domains가 포함된 서명이 필요하다.
