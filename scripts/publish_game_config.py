"""Validate and publish one dev Game Config. Initial creation cannot overwrite an existing key."""
import argparse,json,subprocess
from pathlib import Path
p=argparse.ArgumentParser();p.add_argument('--name',required=True,choices=['daily-gifts','bingo','collection','journey','jackpot','raid','world','world-buildings','world-rewards']);p.add_argument('--profile',required=True);p.add_argument('--region',default='ap-south-1');p.add_argument('--replace-etag',help='Explicit optimistic replacement; increment JSON version first')
p.add_argument("--release-targets", help="Registry of supported iOS Players and publication proofs")
a=p.parse_args();root=Path(__file__).resolve().parents[1];source=root/'config/dev'/(a.name+'.json')
if a.name not in ('bingo', 'daily-gifts'):
 validation = '''
import {parseConfig} from './dist/game-config.js';
import {validateWorldBoxMappings} from './dist/world-config.js';
import {readFileSync} from 'node:fs';
const read = name => parseConfig(name, readFileSync('config/dev/' + name + '.json', 'utf8'), 'dev').data;
validateWorldBoxMappings(read('world').worlds, read('world-rewards'));
'''
 subprocess.run(['node','--input-type=module','-e',validation],cwd=root,check=True)
 active_key = 'game-config/dev/v1/economy-release.json'
 active = subprocess.check_output(['aws','s3api','list-objects-v2','--bucket','yalla-result-pools-533266967583',
   '--prefix',active_key,'--max-keys','1','--query','Contents[0].Key','--output','text','--profile',a.profile,'--region',a.region],text=True).strip()
 if active == active_key:
  raise SystemExit('Economy release is active. Publish this config through the bundled release workflow.')
if a.name in ('world','world-buildings','world-rewards'):
 subprocess.run(['python3',str(root/'scripts/sync_world_playability.py'),'--check'],cwd=root,check=True)
 subprocess.run(['python3',str(root/'scripts/verify_myshelter_activation.py'),
                 *(['--release-targets',a.release_targets] if a.release_targets else [])],
                cwd=root,check=True)
code="import {parseConfig} from './dist/game-config.js';import{readFileSync}from'node:fs';const c=parseConfig(process.argv[1],readFileSync(process.argv[2],'utf8'),'dev');console.log(JSON.stringify({version:c.version,hash:c.contentHash}));"
info=json.loads(subprocess.check_output(['node','--input-type=module','-e',code,a.name,str(source)],cwd=root,text=True))
args=['aws','s3api','put-object','--bucket','yalla-result-pools-533266967583','--key','game-config/dev/v1/'+a.name+'.json','--body',str(source),'--content-type','application/json','--server-side-encryption','AES256','--metadata','config-version='+info['version'],'--profile',a.profile,'--region',a.region]
if a.replace_etag:
 prior=json.loads(subprocess.check_output(['aws','s3api','head-object','--bucket','yalla-result-pools-533266967583','--key','game-config/dev/v1/'+a.name+'.json','--if-match',a.replace_etag,'--profile',a.profile,'--region',a.region],text=True))
 if prior.get('Metadata',{}).get('config-version')==info['version']:
  raise SystemExit('Increment the JSON config version before replacing an existing config.')
if a.replace_etag:
 import tempfile,hashlib
 with tempfile.TemporaryDirectory(prefix='yalla-config-archive-') as temp:
  old=Path(temp)/'prior.json'
  subprocess.check_output(['aws','s3api','get-object','--bucket','yalla-result-pools-533266967583','--key','game-config/dev/v1/'+a.name+'.json','--if-match',a.replace_etag,str(old),'--profile',a.profile,'--region',a.region],text=True)
  previous=json.loads(old.read_text());digest=hashlib.sha256(old.read_bytes()).hexdigest()
  archive='game-config/dev/history/'+a.name+'/'+previous['version']+'-'+digest+'.json'
  copy=subprocess.run(['aws','s3api','put-object','--bucket','yalla-result-pools-533266967583','--key',archive,'--body',str(old),'--if-none-match','*','--content-type','application/json','--profile',a.profile,'--region',a.region],capture_output=True,text=True)
  if copy.returncode and 'PreconditionFailed' not in copy.stderr:raise RuntimeError('Could not archive previous config')
args += ['--if-match',a.replace_etag] if a.replace_etag else ['--if-none-match','*']
result=json.loads(subprocess.check_output(args,cwd=root,text=True))
print(json.dumps({'name':a.name,**info,'etag':result['ETag'],'versionId':result.get('VersionId')}))
