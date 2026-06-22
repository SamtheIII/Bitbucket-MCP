import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { registerBitbucketTools } from './tools/bitbucket';

export function createServer(): McpServer {
  const server = new McpServer(
    { name: 'bitbucket-mcp-server', version: '1.0.0' },
    { capabilities: { tools: {} } },
  );

  registerBitbucketTools(server);

  return server;
}
