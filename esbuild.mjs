import * as esbuild from 'esbuild';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
const { version } = JSON.parse(await readFile('package.json', 'utf8'));
const builds = [
  { entryPoints: ['src/extension.ts'], outfile: 'dist/extension.js', platform: 'node', format: 'cjs', external: ['vscode'], target: 'node20' },
  { entryPoints: ['src/mcp-server.ts'], outfile: 'dist/mcp.cjs', platform: 'node', format: 'cjs', target: 'node20', define: { MCP_VERSION: JSON.stringify(version) } },
  { entryPoints: ['src/webview/main.ts'], outfile: 'dist/webview.js', platform: 'browser', format: 'iife', target: 'es2022' }
].map(options => ({ ...options, bundle: true, sourcemap: true, minify: !process.argv.includes('--watch'), logLevel: 'info' }));
const dependencies = ['@modelcontextprotocol/server', '@modelcontextprotocol/core', 'zod'];
const licenses = await Promise.all(dependencies.map(async name => `${name}\n\n${await readFile(`node_modules/${name}/LICENSE`, 'utf8')}`));
await mkdir('dist', { recursive: true });
await writeFile('dist/mcp-licenses.txt', licenses.join('\n\n'));
if (process.argv.includes('--watch')) {
  await Promise.all(builds.map(async options => (await esbuild.context(options)).watch()));
} else await Promise.all(builds.map(options => esbuild.build(options)));
