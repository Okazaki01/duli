// Pin the DSH SDK's execution ID to the local MCP request. The standard MCP
// metadata field keeps this correlation separate from model-supplied arguments.
import {readFileSync,writeFileSync} from 'node:fs';
const bridge=new URL('./node_modules/@deepseek-ai/dsh-mcp-client/lib/index.js',import.meta.url);
const source=readFileSync(bridge,'utf8');
const from='call: (args, execution) => client.callTool({\n\t\t\t\tname: tool.name,';
if(source.indexOf(from)<0||source.indexOf(from)!==source.lastIndexOf(from))throw Error('DSH_MCP_BRIDGE_VERSION_CHANGED');
const to=from+"\n\t\t\t\t_meta: { 'cn.duli/callId': execution.callId },";
writeFileSync(bridge,source.replace(from,to));
