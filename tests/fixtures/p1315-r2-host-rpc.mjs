import {readFileSync} from 'node:fs';
import {resolve,join} from 'node:path';
import {WitnessClient,safeCode} from '../../packages/recovery-witness/protocol.mjs';
const root=resolve(process.argv[2]??''),peer=process.argv[3],action=process.argv[4];
if(process.platform!=='win32'||root.toLowerCase()!==resolve('C:/ProgramData/DuliR2Lab/48a1d695-ad98-4920-8d8d-9cf15fad72ed').toLowerCase())throw Error('SEALED_HOST_RPC_REQUIRED');
const allowed={floor:['anchor.head','anchor.history'],anchor:['anchor.head','anchor.history','anchor.recover'],
 witness:['inspect','bootstrap','identity.register','identity.revoke','decision.authorize','authority.recover','recover-witness','deny','close'],target:['effect.stats']};
if(!allowed[peer]?.includes(action))throw Error('HOST_RPC_ACTION_NOT_ALLOWED');
let input='';for await(const b of process.stdin){input+=b;if(input.length>2*1024*1024)throw Error('HOST_RPC_INPUT_LIMIT');}
const clients=JSON.parse(readFileSync(join(root,'private/application/host-clients.json'),'utf8'));
const body=input.trim()?JSON.parse(input):{};
try{console.log(JSON.stringify({ok:true,body:await new WitnessClient(clients[peer]).call(action,body)}));}
catch(error){console.log(JSON.stringify({ok:false,code:safeCode(error)}));process.exitCode=1;}
