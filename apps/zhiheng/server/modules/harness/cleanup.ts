import type {dockerCommand} from './component';
type Owner={id:string;containerName:string;containerId?:string;ownerId:string;imageId:string};
const validId=(id:unknown):id is string=>typeof id==='string'&&/^[a-f0-9]{64}$/.test(id);
export async function cleanupOwnedHarness(owner:Owner,proof:any,command:typeof dockerCommand,docker:string){
 const matched=proof?.sessionId===owner.id&&proof?.ownerId===owner.ownerId&&proof?.imageId===owner.imageId;
 if(matched&&proof.stopProof?.confirmed===true)return true;
 const recordedId=validId(owner.containerId)?owner.containerId:matched&&validId(proof.containerId)?proof.containerId:undefined;
 const inspect=await command(docker,['inspect',recordedId??owner.containerName,'--format','{{json .}}']);
 if(inspect.code!==0)return !!recordedId&&/No such (object|container)/i.test(inspect.stderr);
 const c=JSON.parse(inspect.stdout);
 if(!validId(c.Id)||recordedId&&recordedId!==c.Id||c.Config?.Labels?.['cn.duli.session']!==owner.id||c.Config?.Labels?.['cn.duli.owner']!==owner.ownerId||c.Image!==owner.imageId)return false;
 const removed=await command(docker,['rm','--force',c.Id]);
 if(removed.code!==0)return false;
 const after=await command(docker,['inspect',c.Id,'--format','{{json .}}']);
 return after.code!==0&&/No such (object|container)/i.test(after.stderr);
}
