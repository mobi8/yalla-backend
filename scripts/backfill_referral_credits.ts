import { parseArgs } from 'node:util';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, ScanCommand, type ScanCommandOutput } from '@aws-sdk/lib-dynamodb';
import { z } from 'zod';
import { DynamoDropStore, type Write } from '../src/drop.js';
import { GameConfigs } from '../src/game-config.js';
import { referralCredit, referralQualification, verifiedHistoricalBingoLines } from '../src/referral-qualification.js';
import { playerKey } from '../src/repository.js';

const { values } = parseArgs({ options: { table: { type: 'string' }, apply: { type: 'boolean' } } });
if (!values.table) throw new Error('Specify --table. This command only writes with --apply.');
const table = values.table;
const client = DynamoDBDocumentClient.from(new DynamoDBClient({}));
const store = new DynamoDropStore(client, table);
const configs = new GameConfigs(undefined, 'yalla-result-pools-533266967583', 'dev');
const requiredBingoLines = (await configs.load('referral-rewards')).data.requiredBingoLines;
const attribution = z.object({
  PK: z.string(), inviterPlayerId: z.uuid(), inviteePlayerId: z.uuid(), createdAt: z.iso.datetime(),
}).refine(row => row.PK === 'PLAYER#' + row.inviteePlayerId && row.inviterPlayerId !== row.inviteePlayerId);

let cursor: ScanCommandOutput['LastEvaluatedKey'];
let eligible = 0, pending = 0, qualified = 0, existing = 0, invalid = 0;
do {
  const page = await client.send(new ScanCommand({
    TableName: table, ExclusiveStartKey: cursor, Limit: 200, ConsistentRead: true,
    FilterExpression: 'SK = :key AND #status = :attributed',
    ProjectionExpression: 'PK, inviterPlayerId, inviteePlayerId, createdAt',
    ExpressionAttributeNames: { '#status': 'status' },
    ExpressionAttributeValues: { ':key': 'FRIENDS#REFERRAL', ':attributed': 'ATTRIBUTED' },
  }));
  for (const item of page.Items ?? []) {
    const row = attribution.safeParse(item);
    if (!row.success) { invalid++; continue; }
    const { inviterPlayerId, inviteePlayerId, createdAt } = row.data;
    eligible++;
    const { PK, SK, ...initial } = referralQualification(inviteePlayerId, inviterPlayerId, createdAt, requiredBingoLines);
    if (await store.get(inviteePlayerId, SK)) { existing++; continue; }
    const bingo = await store.get(inviteePlayerId, 'BINGO#STATE');
    const completedBingoLines = verifiedHistoricalBingoLines(createdAt, bingo?.board);
    const qualifies = completedBingoLines >= requiredBingoLines;
    if (values.apply) {
      const now = new Date().toISOString();
      const writes: Write[] = [{
        sk: 'BINGO#STATE', value: {},
        check: { key: playerKey(inviteePlayerId, 'BINGO#STATE'), field: 'version', value: bingo?.version ?? null },
      }, {
        sk: SK, value: { ...initial, completedBingoLines,
          ...(qualifies && { status: 'QUALIFIED', qualifiedAt: now }) },
      }];
      if (qualifies) {
        const { SK: creditKey, inviteePlayerId: credited, createdAt: qualifiedAt } = referralCredit(inviterPlayerId, inviteePlayerId, now);
        writes.push({ sk: creditKey, owner: inviterPlayerId, value: { version: 1, inviteePlayerId: credited, createdAt: qualifiedAt } });
      }
      await store.commit(inviteePlayerId, writes);
    }
    if (qualifies) qualified++;
    else pending++;
  }
  cursor = page.LastEvaluatedKey;
} while (cursor);
console.log(JSON.stringify({ table, apply: !!values.apply, requiredBingoLines, eligible, pending, qualified, existing, invalid }));
if (invalid) process.exitCode = 1;
