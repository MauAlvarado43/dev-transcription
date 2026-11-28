import { execFile } from 'node:child_process';
import { promises as fs } from 'node:fs';
import { promisify } from 'node:util';
import { LocalizedError } from './i18n';
import { atomicWrite } from './store';

const run = promisify(execFile);
export type McpClient = 'codex' | 'claude-code' | 'claude-desktop';

export async function installMcpServer(source: string, destination: string, refreshOnly = false): Promise<void> {
  let installed: string | undefined;
  try { installed = await fs.readFile(destination, 'utf8'); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
  if (refreshOnly && installed === undefined) return;
  const bundled = await fs.readFile(source, 'utf8');
  if (installed !== bundled) await atomicWrite(destination, bundled);
}

export async function mcpNodePath(): Promise<string> {
  try {
    const { stdout } = await run('node', ['-p', 'Number(process.versions.node.split(".")[0]) >= 20 ? process.execPath : ""'],
      { windowsHide: true, timeout: 5_000 });
    if (stdout.trim()) return stdout.trim();
  } catch { /* Show the same setup requirement if Node cannot be started. */ }
  throw new LocalizedError('mcpNodeRequired');
}

export function mcpSetup(client: McpClient, node: string, serverPath: string, libraryPath: string, platform = process.platform): string {
  const name = 'dev-transcription';
  const args = [serverPath, libraryPath];
  if (client === 'claude-desktop') return JSON.stringify({ mcpServers: { [name]: { command: node, args } } }, null, 2);
  const quote = (value: string) => "'" + value.replace(/'/g, platform === 'win32' ? "''" : "'\\''") + "'";
  const register = client === 'codex' ? 'codex mcp add' : 'claude mcp add --transport stdio --scope user';
  return `${register} ${name} -- ${[node, ...args].map(quote).join(' ')}`;
}
