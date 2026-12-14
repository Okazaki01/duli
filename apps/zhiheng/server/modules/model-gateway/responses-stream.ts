import {TextDecoder} from 'node:util';
import {ChatStreamCollector,type ChatStreamEvent} from './stream-chat';
import {harnessTransportBytes} from '../../../shared/harness-transport';
import {planHttpCode} from '../../../shared/chatgpt-plan';

export class ResponsesStreamCollector {
  private decoder=new TextDecoder('utf-8',{fatal:true});
  private buffer='';private data:string[]=[];private frameBytes=0;private totalBytes=0;private frames=0;
  private inner:ChatStreamCollector;private final?:any;private finished=false;
  private tool?:{id:string;name:string;arguments:string};private text='';private summaryStarted=false;
  constructor(private signal?:AbortSignal,callback?:(event:ChatStreamEvent)=>void,secret?:string,private plan=false){
    this.inner=new ChatStreamCollector(signal,callback,secret);
  }
  get hasChunks(){return this.totalBytes>0;}
  private emit(delta:unknown,finish:string|null=null,extra:Record<string,unknown>={}){
    this.inner.push(Buffer.from('data: '+JSON.stringify({...extra,choices:[{index:0,delta,finish_reason:finish}]})+'\n\n'));
  }
  push(chunk:Buffer){
    if(this.finished||this.signal?.aborted)throw Error(this.signal?.aborted?'REQUEST_CANCELLED':'PROVIDER_STREAM_INVALID');
    this.totalBytes+=chunk.length;
    try{this.buffer+=this.decoder.decode(chunk,{stream:true});}catch{throw Error('PROVIDER_STREAM_INVALID');}
    this.lines(false);
  }
  private lines(final:boolean){
    for(;;){
      const match=/[\r\n]/.exec(this.buffer);if(!match)break;
      const at=match.index;if(!final&&this.buffer[at]==='\r'&&at===this.buffer.length-1)break;
      const n=this.buffer[at]==='\r'&&this.buffer[at+1]==='\n'?2:1,line=this.buffer.slice(0,at);
      this.buffer=this.buffer.slice(at+n);this.frameBytes+=Buffer.byteLength(line,'utf8')+n;
      if(this.frameBytes>harnessTransportBytes)throw Error('PROVIDER_STREAM_FRAME_TOO_LARGE');
      if(!line){if(this.data.length)this.frame(this.data.join('\n'));this.data=[];this.frameBytes=0;}
      else if(line.startsWith('data:'))this.data.push(line.slice(5).replace(/^ /,''));
    }
    if(Buffer.byteLength(this.buffer,'utf8')+this.frameBytes>harnessTransportBytes)throw Error('PROVIDER_STREAM_FRAME_TOO_LARGE');
  }
  private frame(value:string){
    this.frames++;
    if(value==='[DONE]'){if(!this.final)throw Error('PROVIDER_STREAM_INCOMPLETE');return;}
    if(this.final)throw Error('PROVIDER_STREAM_INVALID');
    let event:any;try{event=JSON.parse(value);}catch{throw Error('PROVIDER_STREAM_INVALID');}
    if(!event||typeof event.type!=='string')throw Error('PROVIDER_STREAM_INVALID');
    switch(event.type){
      case 'response.output_text.delta':
        if(typeof event.delta!=='string')throw Error('PROVIDER_STREAM_INVALID');
        this.text+=event.delta;
        this.emit({content:event.delta});break;
      case 'response.reasoning_summary_text.delta':
        if(typeof event.delta!=='string')throw Error('PROVIDER_STREAM_INVALID');
        this.emit({reasoning_content:(this.summaryStarted?'':'【模型思考摘要】\n')+event.delta});this.summaryStarted=true;break;
      case 'response.output_item.added':
        if(event.item?.type==='function_call'){
          if(this.plan&&event.item.namespace!=null&&event.item.namespace!=='duli')throw Error('PLAN_UNSUPPORTED');
          if(this.tool||typeof event.item.call_id!=='string'||typeof event.item.name!=='string')throw Error('HARNESS_TOOL_PROTOCOL_INVALID');
          this.tool={id:event.item.call_id,name:event.item.name,arguments:''};
          this.emit({tool_calls:[{index:0,id:this.tool.id,type:'function',function:{name:this.tool.name,arguments:''}}]});
        }
        break;
      case 'response.function_call_arguments.delta':
        if(!this.tool||typeof event.delta!=='string')throw Error('HARNESS_TOOL_PROTOCOL_INVALID');
        this.tool.arguments+=event.delta;if(Buffer.byteLength(this.tool.arguments,'utf8')>harnessTransportBytes)throw Error('HARNESS_TOOL_PROTOCOL_INVALID');
        this.emit({tool_calls:[{index:0,function:{arguments:event.delta}}]});break;
      case 'response.completed':
      case 'response.incomplete':
        if(this.plan&&(event.type!=='response.completed'||event.response?.status!=='completed'))throw Error('PLAN_PROTOCOL');
        if(!event.response||typeof event.response!=='object')throw Error('PROVIDER_STREAM_INVALID');
        this.final=event.response;break;
      case 'response.failed':
      case 'error':throw Error(this.plan?planHttpCode(event.response?.error?.code??event.error?.code??event.code,400):'PROVIDER_STREAM_INVALID');
      default:break;
    }
  }
  finish(){
    if(this.finished||this.signal?.aborted)throw Error(this.signal?.aborted?'REQUEST_CANCELLED':'PROVIDER_STREAM_INVALID');
    this.finished=true;
    try{this.buffer+=this.decoder.decode();}catch{throw Error('PROVIDER_STREAM_INVALID');}
    this.lines(true);
    if(this.buffer||this.data.length||!this.final||!Array.isArray(this.final.output))throw Error('PROVIDER_STREAM_INCOMPLETE');
    const calls=this.final.output.filter((x:any)=>x.type==='function_call');
    const finalText=this.final.output.filter((x:any)=>x.type==='message').flatMap((x:any)=>x.content??[]).filter((x:any)=>x.type==='output_text').map((x:any)=>x.text).join('');
    if(finalText!==this.text||calls.length!==(this.tool?1:0)||
      this.tool&&(calls[0].call_id!==this.tool.id||calls[0].name!==this.tool.name||calls[0].arguments!==this.tool.arguments))throw Error('PROVIDER_STREAM_INVALID');
    const status=this.final.status,reason=status==='incomplete'?'length':this.tool?'tool_calls':'stop',u=this.final.usage;
    this.emit({},reason,{id:this.final.id,model:this.final.model});
    if(u)this.inner.push(Buffer.from('data: '+JSON.stringify({choices:[],usage:{prompt_tokens:u.input_tokens,completion_tokens:u.output_tokens,total_tokens:u.total_tokens}})+'\n\n'));
    this.inner.push(Buffer.from('data: [DONE]\n\n'));
    this.inner.finish();
    return this.final;
  }
  toolComplete(id:string,name:string,args:string){this.inner.toolComplete(id,name,args);}
}

