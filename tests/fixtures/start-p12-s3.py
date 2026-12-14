"""Create or reopen ONLY the tagged loopback P1.2 synthetic S3 service. Never print credentials."""
from pathlib import Path
import os,sys,uuid,secrets,json,socket,subprocess,time
root=Path(__file__).resolve().parents[2];p=root/'work/tasks/duli-p12';private=p/'.private';private.mkdir(exist_ok=True,parents=True)
docker=os.environ.get('DULI_DOCKER_CLI') or str(Path(os.environ['LOCALAPPDATA'])/'Programs/DockerDesktop/resources/bin/docker.exe')
def cmd(*args):return subprocess.run([docker,*args],capture_output=True,text=True,encoding="utf8",errors="replace",check=True,timeout=40).stdout.strip()
config=private/'service.json'
if config.exists():
 s=json.loads(config.read_text(encoding='utf8'));n=s['container'];i=json.loads(cmd('inspect',n))[0]
 assert n.startswith('duli-p12-') and i['Config']['Labels'].get('duli.p12')=='test'
 assert i['HostConfig']['PortBindings']['8333/tcp'][0]['HostIp']=='127.0.0.1'
 if sys.argv[1:]==['stop']:
  if i['State']['Running']:cmd('stop','--time','4',n)
  print('Stopped owned S3 fixture; retained data.');sys.exit(0)
 if not i['State']['Running']:cmd('start',n)
else:
 if sys.argv[1:]==['stop']:sys.exit(0)
 n='duli-p12-'+uuid.uuid4().hex[:10];key=secrets.token_hex(16);secret=secrets.token_hex(32)
 with socket.socket() as sock:sock.bind(('127.0.0.1',0));port=sock.getsockname()[1]
 data=p/'synthetic-s3';data.mkdir(exist_ok=True);identity=private/(n+'.json')
 identity.write_text(json.dumps({'identities':[{'name':'synthetic','credentials':[{'accessKey':key,'secretKey':secret}],'actions':['Admin','Read','Write','List','Tagging']}]}),encoding='utf8')
 cmd('run','-d','--name',n,'--label','duli.p12=test','--user','1000:1000','--cap-drop','ALL','--security-opt','no-new-privileges','--read-only','--memory','1g','--cpus','1','--pids-limit','128','--log-opt','max-size=5m','--tmpfs','/tmp:size=64m','--publish',f'127.0.0.1:{port}:8333','--mount',f'type=bind,source={data},target=/data','--mount',f'type=bind,source={identity},target=/config.json,readonly','chrislusf/seaweedfs@sha256:57877e32bb90073b37dc109b438ba66e84fd5ed9ced5f5c04f56444ef243ce59','mini','-dir=/data','-ip=127.0.0.1','-ip.bind=0.0.0.0','-s3.config=/config.json','-master.volumeSizeLimitMB=128','-volume.max=4','-admin.ui=false','-webdav=false')
 config.write_text(json.dumps({'endpoint':f'http://127.0.0.1:{port}','bucket':n,'container':n,'key':key,'secret':secret}),encoding='utf8')
print('Owned synthetic service ready to initialize bucket.')
