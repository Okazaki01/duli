import { randomUUID } from 'node:crypto';
import { WitnessError } from './protocol.mjs';

/** Retry only an authenticated, explicit pre-consumption BUSY denial under the same command identity.
 * Never retries a lost response, timeout, UNKNOWN, HTTP send to a provider, or an accepted operation.
 */
export async function beforeAcceptance(client,action,body,commandId=randomUUID()){
  if(!['operation.prepare','operation.accept'].includes(action))throw new WitnessError('PREACCEPT_ACTION_REQUIRED');
  const until=Date.now()+3000;
  for(;;){
    try{return await client.call(action,body,commandId);}
    catch(error){
      if(error?.code!=='AUTHORITY_BUSY'||Date.now()>=until)throw error;
      await new Promise(resolve=>setTimeout(resolve,40));
    }
  }
}
