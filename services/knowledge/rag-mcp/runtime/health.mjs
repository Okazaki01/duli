import { request } from 'node:http';
const req = request({ socketPath: '/run/duli-rag/mcp.sock', path: '/health', method: 'GET', timeout: 3000 }, response => {
  response.resume(); process.exitCode = response.statusCode === 200 ? 0 : 1;
});
req.on('timeout', () => req.destroy()); req.on('error', () => { process.exitCode = 1; }); req.end();
