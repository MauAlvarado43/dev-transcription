import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { installMcpServer, mcpSetup } from '../src/mcp-setup';
import { LibraryStore } from '../src/store';

test('bundled MCP serves edited text, speakers, timing, and legacy transcripts over stdio', { timeout: 12_000 }, async t => {
  const dir = await fs.mkdtemp(join(tmpdir(), "dev-transcription's mcp "));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const server = join(dir, 'mcp.cjs');
  await build({
    entryPoints: [fileURLToPath(new URL('../src/mcp-server.ts', import.meta.url))],
    outfile: server, platform: 'node', format: 'cjs', bundle: true, target: 'node20',
    define: { MCP_VERSION: '"0.0.0-test"' }
  });
  const store = new LibraryStore(join(dir, 'library'));
  await store.init();
  const collection = await store.createCollection('Reunión técnica');
  const source = join(dir, 'Arquitectura.mp4');
  await fs.writeFile(source, 'video bytes');
  const video = await store.importVideo(collection.id, source);
  const second = await store.importVideo(collection.id, source);
  await store.updateVideo(second.id, { title: 'Anterior' });
  await store.importVideo(collection.id, source);
  const recognition = { version: 1 as const, language: 'es', duration: 20, model: 'test', device: 'cpu' };
  await store.saveTranscript(second.id, { ...recognition, segments: [{ start: 1, end: 5, text: 'Frase antigua.' }] });
  await fs.unlink(join(store.videoDir(second.id), 'transcript.md'));
  await store.saveTranscript(video.id, {
    ...recognition,
    speakers: [{ id: 'actor-001', name: 'Lucía' }],
    segments: [{ id: 'segment-000001', start: 9.5, end: 14.25, text: 'Original.', speakerId: 'actor-001' }]
  });
  const edited = (await store.text(video.id)).replace('Original.', 'Decisión de migrar el servicio.') + '\nNota del equipo.';
  await store.saveText(video.id, edited);

  const child = spawn(process.execPath, [server, store.root], { cwd: dir, stdio: 'pipe' });
  const closed = once(child, 'close');
  const lines = createInterface({ input: child.stdout });
  const replies = lines[Symbol.asyncIterator]();
  let sequence = 0;
  const notify = (method: string) => child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method }) + '\n');
  async function request(method: string, params?: unknown) {
    const id = ++sequence;
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    const reply = await replies.next();
    assert.equal(reply.done, false);
    const message = JSON.parse(reply.value);
    assert.equal(message.id, id);
    return message.result;
  }
  const call = (name: string, args: unknown) => request('tools/call', { name, arguments: args });
  const data = async (name: string, args: unknown) => {
    const reply = await call(name, args);
    assert.equal(reply.isError, undefined, reply.content[0].text);
    return JSON.parse(reply.content[0].text);
  };
  try {
    const initialized = await request('initialize', {
      protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1.0.0' }
    });
    assert.equal(initialized.serverInfo.name, 'dev-transcription');
    notify('notifications/initialized');
    const { tools } = await request('tools/list');
    assert.deepEqual(tools.map((tool: { name: string }) => tool.name).sort(), ['list_transcripts', 'read_transcript', 'search_transcripts']);
    assert.ok(tools.every((tool: { annotations: { readOnlyHint: boolean } }) => tool.annotations.readOnlyHint));
    const first = await data('list_transcripts', { collection: 'tecnica', limit: 1 });
    assert.equal(first.nextOffset, 1);
    const rest = await data('list_transcripts', { collection: 'tecnica', offset: first.nextOffset });
    assert.deepEqual(new Set([first.items[0].videoId, rest.items[0].videoId]), new Set([video.id, second.id]));
    assert.equal(rest.nextOffset, null);
    const search = await data('search_transcripts', { query: 'DECISION', speaker: 'lucia' });
    assert.deepEqual(search.items.map(({ videoId, text, speaker, startSeconds, endSeconds }: { videoId: string } & Record<string, unknown>) =>
      ({ videoId, text, speaker, startSeconds, endSeconds })), [
      { videoId: video.id, text: 'Decisión de migrar el servicio.', speaker: 'Lucía', startSeconds: 9.5, endSeconds: 14.25 }
    ]);
    assert.deepEqual((await data('search_transcripts', { query: 'Original.' })).items, []);
    assert.equal((await data('search_transcripts', { query: 'anterior' })).items[0].match, 'metadata');
    const timed = await data('read_transcript', { videoId: video.id, startSeconds: 10, endSeconds: 12 });
    assert.deepEqual(timed.items.map((entry: { text: string }) => entry.text), ['Decisión de migrar el servicio.']);
    const complete = await data('read_transcript', { videoId: video.id });
    assert.equal(complete.items.at(-1).text, 'Nota del equipo.');
    assert.equal((await data('read_transcript', { videoId: second.id })).items[0].text, 'Frase antigua.');
    assert.ok((await call('read_transcript', { videoId: '../bad' })).isError);
    assert.ok((await call('read_transcript', { videoId: video.id, startSeconds: 10, endSeconds: 5 })).isError);
    assert.equal(await store.text(video.id), edited);
  } finally {
    lines.close();
    child.stdin.end();
    child.kill();
    await closed;
  }
});

test('MCP setup keeps paths stable and quotes spaces and apostrophes for each client', async t => {
  const dir = await fs.mkdtemp(join(tmpdir(), 'dev-transcription-mcp-setup-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const bundle = join(dir, 'bundle.cjs');
  const installed = join(dir, 'mcp.cjs');
  await fs.writeFile(bundle, 'first');
  await installMcpServer(bundle, installed, true);
  await assert.rejects(fs.access(installed), { code: 'ENOENT' });
  await installMcpServer(bundle, installed);
  assert.equal(await fs.readFile(installed, 'utf8'), 'first');
  await fs.writeFile(bundle, 'updated');
  await installMcpServer(bundle, installed, true);
  assert.equal(await fs.readFile(installed, 'utf8'), 'updated');

  assert.equal(mcpSetup('codex', '/usr/bin/node', "/a b/c's.cjs", '/a b/library', 'linux'),
    "codex mcp add dev-transcription -- '/usr/bin/node' '/a b/c'\\''s.cjs' '/a b/library'");
  assert.equal(mcpSetup('claude-code', 'node.exe', "C:\\a b\\c's.cjs", 'C:\\a b\\library', 'win32'),
    "claude mcp add --transport stdio --scope user dev-transcription -- 'node.exe' 'C:\\a b\\c''s.cjs' 'C:\\a b\\library'");
  assert.deepEqual(JSON.parse(mcpSetup('claude-desktop', '/usr/bin/node', installed, dir)),
    { mcpServers: { 'dev-transcription': { command: '/usr/bin/node', args: [installed, dir] } } });
});
