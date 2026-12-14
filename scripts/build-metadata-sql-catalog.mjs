import {parseAst} from 'rolldown/parseAst';
import {readFile,writeFile} from 'node:fs/promises';
import {createHash} from 'node:crypto';
const files=['packages/scheduler/src/engine.ts','packages/scheduler/src/event-bus.ts','packages/scheduler/src/consistency.ts','packages/scheduler/src/event-schema.ts'];
const parsed=new Map(),hashes={};
for(const path of files){const text=await readFile(path,'utf8');hashes[path]=createHash('sha256').update(text).digest('hex');parsed.set(path,parseAst(text,{lang:'ts'},path));}
const statements=file=>parsed.get(file).body.map(n=>n.declaration??n);
const members=(file,name)=>statements(file).find(n=>n.type==='ClassDeclaration'&&n.id?.name===name).body.body;
const bus=members(files[1],'EventBus'),view=bus.find(n=>n.key?.name==='visible').value.body.body.find(n=>n.type==='ReturnStatement').argument;
const localVisible=view.alternate.quasis[0].value.cooked;
function literal(node){
 if(node.type==='Literal'&&typeof node.value==='string')return node.value;
 if(node.type==='TemplateLiteral'&&!node.expressions.length)return node.quasis[0].value.cooked;
 if(node.type==='BinaryExpression'&&node.operator==='+')return literal(node.left)+literal(node.right);
 if(node.type==='CallExpression'&&node.callee.type==='MemberExpression'&&node.callee.object.type==='ThisExpression'&&node.callee.property.name==='visible')return localVisible;
 throw Error('REVIEW_UNSUPPORTED_SQL_EXPRESSION: '+node.type);
}
function queries(node){const out=[];function visit(n){if(!n||typeof n!=='object')return;if(n.type==='CallExpression'&&n.callee.type==='MemberExpression'&&n.callee.property.name==='query')out.push(literal(n.arguments[0]));for(const v of Object.values(n))if(Array.isArray(v))v.forEach(visit);else if(v&&typeof v==='object')visit(v);}visit(node);return out;}
const engine=members(files[0],'Scheduler');
const read=[];for(const name of ['run','own','inspect','controlInfo'])read.push(...queries(engine.find(n=>n.key?.name===name)));
const derived=[...read];for(const name of ['audit','claim','consume','ack','fail'])derived.push(...queries(bus.find(n=>n.key?.name===name)));
derived.push(...queries(statements(files[2]).find(n=>n.type==='FunctionDeclaration'&&n.id?.name==='consumeTaskProjection')));
const distinct=v=>[...new Set(v)].sort();
const schema=statements(files[3]).find(n=>n.type==='VariableDeclaration'&&n.declarations.some(d=>d.id?.name==='eventSchemaV7')).declarations.find(d=>d.id?.name==='eventSchemaV7').init.quasis[0].value.cooked;
const trigger=schema.match(/CREATE TRIGGER sched_bus_task[\s\S]*?\nEND;/)?.[0].replace(/;$/,'');
if(!trigger)throw Error('REVIEW_CANONICAL_TRIGGER_MISSING');
const mutationTables=distinct(derived.flatMap(sql=>sql.match(/^(?:UPDATE |INSERT INTO )(\w+)/)?.[1]??[]));
const output='// Reviewed fixed SQL only. Regenerate explicitly after reviewing changes to these consumers.\n'+
 'export const metadataCatalogSources = '+JSON.stringify(hashes,null,2)+' as const;\n'+
 'export const metadataReadSql = new Set<string>('+JSON.stringify(distinct(read),null,2)+');\n'+
 'export const metadataDerivedSql = new Set<string>('+JSON.stringify(distinct(derived),null,2)+');\n'+
 'export const metadataMutationTables = new Set<string>('+JSON.stringify(mutationTables)+');\n'+
 'export const metadataAllowedTriggers = '+JSON.stringify([{name:'sched_bus_task',table:'sched_outbox',sql:trigger}],null,2)+' as const;\n';
await writeFile('packages/scheduler/src/metadata-sql.ts',output);
console.log(JSON.stringify({read:distinct(read).length,derived:distinct(derived).length,sourceHashes:hashes}));
