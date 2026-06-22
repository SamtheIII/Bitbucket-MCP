import dotenv from 'dotenv';
import path from 'path';

const root = path.resolve(__dirname, '..');
dotenv.config({ path: [path.join(root, '.env.local'), path.join(root, '.env')], quiet: true });

import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { createServer } from './server';

async function main() {
  if (!process.env.BITBUCKET_WORKSPACE) {
    process.stderr.write('Error: BITBUCKET_WORKSPACE must be set in .env or .env.local\n');
    process.exit(1);
  }
  if (!process.env.BITBUCKET_EMAIL) {
    process.stderr.write('Error: BITBUCKET_EMAIL must be set in .env or .env.local\n');
    process.exit(1);
  }
  if (!process.env.BITBUCKET_API_TOKEN) {
    process.stderr.write('Error: BITBUCKET_API_TOKEN must be set in .env or .env.local\n');
    process.exit(1);
  }

  const server = createServer();
  const transport = new StdioServerTransport();
  await server.connect(transport);
}

main().catch((err) => {
  process.stderr.write(`Fatal: ${String(err)}\n`);
  process.exit(1);
});
