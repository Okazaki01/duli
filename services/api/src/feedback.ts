import { Database } from './database';
import { fail, hash, type Principal } from './identity';
import { feedbackCommandSchema, feedbackListQuerySchema } from '../../../packages/contracts/src/cloud-feedback';

const messages:Record<string,string>={NOT_FOUND:'找不到此反馈或当前无权查看。',OPERATION_NOT_FOUND:'尚未查到原反馈操作回执。',
 VERSION_CONFLICT:'反馈已发生变化，请刷新当前状态后再决定。',TICKET_EXISTS:'该反馈编号已有记录，请核对原请求。',
 CONTROL_SESSION_REQUIRED:'请重新核验密码并开启平台管理会话。',PLATFORM_ADMIN_REQUIRED:'当前没有有效的平台管理权限。',
 TICKET_TERMINAL:'该反馈已结束或撤回，请按当前状态重新操作。',TICKET_NOT_CLOSED:'此反馈尚未结束。',
 IDEMPOTENCY_CONFLICT:'原反馈操作编号对应的内容已变化。',SESSION_EXPIRED:'登录已失效，请重新登录。'};
export class CloudFeedback {
 private timer?:ReturnType<typeof setInterval>;
 private running?:Promise<void>;
 constructor(private readonly db:Database,private readonly generation?:string){}
 private actor(user:Principal){if(!this.generation)fail(503,'FEEDBACK_GENERATION_REQUIRED','当前服务缺少恢复代次。');return[user.id,user.sessionId,user.permissionRevision??1,this.generation];}
 private token(token?:string){return hash(token&&/^[a-f0-9]{64}$/.test(token)?token:'');}
 private async query(sql:string,values:unknown[],receipt=false){
  const result=(await this.db.identity.query(sql,values)).rows[0].result;
  if(result?.status==='REJECTED'&&!(receipt&&result.operationId)){
   const code=result.code??'FEEDBACK_REJECTED';fail(code==='SESSION_EXPIRED'?401:['NOT_FOUND','OPERATION_NOT_FOUND'].includes(code)?404:403,code,messages[code]??'反馈操作未完成，请核对输入和当前状态。');
  }
  return result;
 }
 list(user:Principal,input:unknown,token?:string){const value=feedbackListQuerySchema.parse(input);return this.query('SELECT feedback.list_tickets($1,$2,$3,$4,$5,$6,$7) result',[...this.actor(user),this.token(token),value.all==='1',value.before??null]);}
 detail(user:Principal,id:string,input:unknown,token?:string){const value=feedbackListQuerySchema.omit({all:true}).parse(input);return this.query('SELECT feedback.detail($1,$2,$3,$4,$5,$6,$7) result',[...this.actor(user),this.token(token),id,value.before??null]);}
 command(user:Principal,input:unknown,token?:string){
  const value=feedbackCommandSchema.parse(input);
  if(['publish-projection','withdraw-projection','acknowledge-projection'].includes(value.kind))return this.query('SELECT feedback.projection_command($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) result',[
   ...this.actor(user),value.kind,value.ticketId,'expectedRevision'in value?value.expectedRevision:null,
   'expectedContentRevision'in value?value.expectedContentRevision:null,'snapshot'in value?value.snapshot:null,value.operationId,hash(JSON.stringify(value)),'confirmMetadata'in value&&value.confirmMetadata],true);
  return this.query('SELECT feedback.command($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15) result',[
   ...this.actor(user),this.token(token),value.kind,value.ticketId,'expectedRevision'in value?value.expectedRevision:null,
   'content'in value?value.content:null,'source'in value?value.source??null:null,'reply'in value?value.reply:null,'status'in value?value.status:null,
   value.operationId,hash(JSON.stringify(value)),'confirmSelectedText'in value&&value.confirmSelectedText],true);
 }
 receipt(user:Principal,id:string){return this.query('SELECT feedback.receipt($1,$2,$3,$4,$5) result',[...this.actor(user),id],true);}
 projection(user:Principal,id:string,input:unknown,token?:string){const value=feedbackListQuerySchema.omit({all:true}).parse(input);return this.query('SELECT feedback.projection_state($1,$2,$3,$4,$5,$6,$7) result',[...this.actor(user),this.token(token),id,value.before??null]);}
 startMaintenance(){
  this.timer=setInterval(()=>{if(!this.running)this.running=this.db.identity.query('SELECT feedback.expire_text(100)').then(()=>this.db.identity.query('SELECT notifications.prune(100)')).then(()=>{}).catch(()=>{console.warn('FEEDBACK_RETENTION_DEFERRED');}).finally(()=>{this.running=undefined;});},60000);this.timer.unref();
 }
 async close(){if(this.timer)clearInterval(this.timer);await this.running;}
}
