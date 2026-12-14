// Synthetic certificate-state coverage for the existing local management UI.
import {spawn} from 'node:child_process';
import {createRequire} from 'node:module';
import {once} from 'node:events';
import {resolve,join} from 'node:path';
import {mkdir} from 'node:fs/promises';
const require=createRequire(import.meta.url);
const {chromium}=require('playwright');
const fixture=`
import datetime as dt,json,sys,threading
import admin_console as panel
from test_admin_console import FakeAPI
state=panel.State(FakeAPI());server=panel.Server(('127.0.0.1',0),state)
selection={'case':'ok'}
def collect(args):
 now=dt.datetime.now(dt.timezone.utc)
 certificate={'domain':'api.duli-ai.cn','checkedAtUtc':now.isoformat(),'expiresAtUtc':(now+dt.timedelta(days=89)).isoformat(),'daysRemaining':89,'status':'OK','timerActive':True,'issues':[],'renewal':{'state':'VERIFIED','mode':'force','updatedAtUtc':now.isoformat()}}
 if selection['case']=='failed':certificate.update(status='WARNING',issues=['CERTIFICATE_RENEWAL_FAILED'],renewal={'state':'FAILED','mode':'normal'})
 if selection['case']=='stale':certificate['checkedAtUtc']=(now-dt.timedelta(hours=1)).isoformat()
 if selection['case']=='critical':certificate.update(status='CRITICAL',daysRemaining=3,issues=['CERTIFICATE_EXPIRING_CRITICAL'])
 return {'resources':{},'containers':[{'name':'duli-control-nonprod-api-1','status':'running','health':'healthy'}],'maintenance':{'status':'OK','atUtc':now.isoformat(),'issues':[],'certificate':certificate}}
server.collect=collect
def control():
 for line in sys.stdin:
  selection.update(json.loads(line))
threading.Thread(target=control,daemon=True).start()
print(json.dumps({'port':server.server_port,'token':state.bootstrap()['bootstrapToken']}),flush=True)
server.serve_forever()
`;
const child=spawn('python',['-u','-B','-c',fixture],{cwd:process.cwd(),stdio:['pipe','pipe','pipe']});
let browser;
try{
 let output='';for await(const data of child.stdout){output+=data;if(output.includes('\n'))break}
 const {port,token}=JSON.parse(output.trim());
 browser=await chromium.launch({headless:true,executablePath:process.env.DULI_TEST_CHROME||'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',args:['--host-resolver-rules=MAP duli-admin.localhost 127.0.0.1']});
 const page=await browser.newPage({viewport:{width:1100,height:820}});
 await page.goto('http://duli-admin.localhost:'+port+'/#bootstrap='+token);
 await page.getByText('证书与自动续期',{exact:true}).waitFor();
 await page.getByText(/剩余 89 天/).waitFor();
 for(const [name,text] of [['failed','续期失败，请查看处置提示'],['critical','证书即将到期，请立即处理'],['stale','检查信息已过时，请重新核对']]){
  child.stdin.write(JSON.stringify({case:name})+'\n');
  await page.getByRole('button',{name:'刷新',exact:true}).click();
  await page.getByText(text,{exact:true}).waitFor();
 }
 const screenshots=resolve('..','..','..','..','work/tasks/duli-server-s84-20261115/evidence');
 await mkdir(screenshots,{recursive:true});
 await page.screenshot({path:join(screenshots,'certificate-panel-stale.png'),fullPage:true});
 console.log('PASS: certificate current, failed, critical, stale UI states');
}finally{
 if(browser)await browser.close();child.kill();if(child.exitCode===null)await once(child,'exit').catch(()=>{});
}
