# Yalla Backend

Backend services for Yalla Journey.

Tech Stack:
- Node.js / TypeScript
- AWS Lambda
- Amazon DynamoDB
- Amazon API Gateway

Bundle 1 uses Cognito User Pool Guest credentials, atomic DynamoDB provisioning,
and JWT-protected Player / Progress / Wallet reads.

See [implementation and Unity integration](docs/05-bundle1-implementation.md).
Use Node.js 24 (`nvm use`), then `npm ci`, `npm run typecheck`, and `npm test`.
Deployment is explicit: `python3 scripts/deploy.py --environment dev --profile yalla-dev --region ap-south-1`.

Bundle 2 Session/Drop 서버 정산 및 iPhone 인수 검사: [구현·검증 문서](docs/09-bundle2-implementation.md).

Bundle 2.1 Jackpot/Raid 및 Collection/Journey S3 Config: [구현·검증 문서](docs/10-bundle21-implementation.md).

Bundle 3 World/Building/Progress/Reward: [구현·검증 문서](docs/12-bundle3-implementation.md).

MyShelter 원격 S3 콘텐츠 게시와 서버 Game Config 개방은 별도 절차다. 개발 환경의 월드 세트, 검증 명령 및 롤백은 [월드 활성화 운영 가이드](docs/world-activation.md)를 참조한다.

소셜 기능과 운영 기준은 [친구·랭킹·Village HELP](docs/friends-system.md), [봇 ATTACK·RAID](docs/Yalla_Journey_Bot_Attack_Raid_Policy_DEV_Final.md)를 참조한다.
