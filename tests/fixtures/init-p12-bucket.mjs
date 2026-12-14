import {readFile} from 'node:fs/promises';import {S3Client,CreateBucketCommand,PutBucketVersioningCommand,HeadBucketCommand,GetBucketVersioningCommand} from '@aws-sdk/client-s3';
const s=JSON.parse(await readFile('work/tasks/duli-p12/.private/service.json','utf8'));
if(!/^http:\/\/127\.0\.0\.1:\d+$/.test(s.endpoint)||!/^duli-p12-[a-f0-9]+$/.test(s.bucket))throw Error('Not a dedicated test fixture');
const c=new S3Client({endpoint:s.endpoint,region:'us-east-1',forcePathStyle:true,credentials:{accessKeyId:s.key,secretAccessKey:s.secret}});try{
 let ready=false;for(let i=0;i<30;i++){try{await c.send(new HeadBucketCommand({Bucket:s.bucket}));ready=true;break}catch(e){if(e.$metadata?.httpStatusCode===404){await c.send(new CreateBucketCommand({Bucket:s.bucket}));ready=true;break}await new Promise(r=>setTimeout(r,500))}}if(!ready)throw Error('Fixture not ready');
 if((await c.send(new GetBucketVersioningCommand({Bucket:s.bucket}))).Status!=='Enabled')await c.send(new PutBucketVersioningCommand({Bucket:s.bucket,VersioningConfiguration:{Status:'Enabled'}}));console.log('Prepared synthetic versioned bucket')
}finally{c.destroy()}
