# MyShelter 월드 활성화

## 운영 경계

dev `world-bundle-v2`는 World 01~15를 개방하며 World 16~100은 잠금 상태다. World 01은 앱 내장이고 World 02~15의 본체와 썸네일은 원격 게시되어 있다. 월드당 완료 보상은 현재 100 YP다. 선행 완료와 보상 영수증을 유지하며, 다음 월드가 잠겨 있으면 이동을 시작하지 않는다.

- **World Editor**는 콘텐츠를 콘텐츠 전용 S3에 게시한다. 월드 개방이나 보상을 변경하지 않는다.
- **백엔드 Game Config**는 순서, 선행 조건, 개방, 업그레이드와 보상을 관리한다. 기준 파일은 `config/dev/world.json`, `world-buildings.json`, `world-rewards.json`이다. 비공개 S3의 `game-config/dev/v1/`에 게시한다.
- **yalla-ops**는 dev Telegram 운영 명령과 Attack/Raid 알림을 담당한다. 월드 개방은 DEV LiveOps의 월드 관리에서 기존 게시 증명을 검증해 경제 릴리스로 게시한다. [Telegram 운영](https://github.com/mobi8/yalla-ops)

## 월드 개방 절차

1. Unity World Editor에서 22개 이미지와 Layout을 등록·게시하고 HTTPS 검증을 완료한다. World 16~100에 이미 정의된 ID와 순서, 선행 관계를 유지한다.
2. World/Building 설정의 아트 키를 등록된 월드 콘텐츠와 맞춘다. 승인된 보상을 `world-rewards.json`에서 `confirmed`로 설정한다. 개방할 월드는 `enabled: true`, `contentState: READY`로 설정한다. 서버가 필수 설정을 검사해 `playable`을 계산한다.
3. 세 파일에 같은 `releaseId`를 적용하고 각 파일 버전을 올린다. `python3 scripts/sync_world_playability.py`로 인접 Unity 저장소의 `MyShelterWorldAvailability.json`을 갱신한다.
4. 아래 명령으로 검증한다. `release-targets.json`의 `targets`에는 지원하는 모든 iOS Player의 `platform`, `appBuildVersion`, `playerVersion`, `unityVersion`, `addressablesVersion`, `baselineSha256`, `baseUrl`, 게시 증명 파일 상대 경로 `proof`를 기록한다.

```sh
python3 scripts/extract_world_configs.py --check
python3 scripts/sync_world_playability.py --check
python3 scripts/verify_myshelter_activation.py --release-targets release-targets.json
```

5. 로컬 백엔드 빌드 결과 `dist/game-config.js`를 준비하고 기존 객체별 ETag를 확인한 뒤 세 파일을 같은 세트로 게시한다. 아래 명령의 파일명과 ETag를 파일별 값으로 바꾼다.

```sh
python3 scripts/publish_game_config.py --name world --profile yalla-dev \
  --release-targets release-targets.json --replace-etag YOUR_WORLD_ETAG
```

게시기는 세트 검증과 지원 Player의 원격 게시 증명 검사를 실행하고 기존 객체를 이력 경로에 보존한다. 세 객체 교체 중에는 releaseId 불일치로 요청이 잠시 실패할 수 있다. 캐시 TTL 60초 경과 후 `/worlds/state`에서 releaseId와 플레이 가능 범위를 확인한다. 복구 시 세 객체를 같은 이전 releaseId로 되돌린다.

## 검증 상태

dev 콘텐츠 게시와 월드 개방 검증 도구는 구현됐다. 실제 Release iPhone의 연속 월드 이동, 신규 콘텐츠 개방 후 재실행, 오프라인 재시도 및 보상 중복 방지는 기기 검수가 필요하다. DEV LiveOps의 조회·검증 사용법은 [yalla-ops README](../../yalla-ops/README.md#월드-관리와-확률-검증)를 참조한다. DEV 게시 전 호환 서버 배포가 필요하며, 이 단계에서는 실제 게시를 실행하지 않았다.
