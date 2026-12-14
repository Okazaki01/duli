import {readFixture,searchCall} from '../../apps/zhiheng/tests/p4-fixture.ts';
const fixture=readFixture({path:process.argv[2],key:Buffer.from(process.env.P4_SYNTHETIC_KEY,'base64')});
const {grant,capability}=await fixture.issue();const request=searchCall(grant);
fixture.source.controls.searchHook=()=>new Promise(()=>{process.send?.({grantId:grant.id,capability,request});});
void fixture.service.invoke(request,capability);
setInterval(()=>{},1000);
