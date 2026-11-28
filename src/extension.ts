import { t, locale, setLocale, localizeError, localizeMessage, LocalizedError } from './i18n';
import * as vscode from 'vscode';
import * as path from 'node:path';
import { randomBytes } from 'node:crypto';
import { homedir } from 'node:os';
import { LibraryStore } from './store';
import { Engine } from './engine';
import { TranscriptionQueue } from './queue';
import { Cancelled } from './process';
import { VIDEO_EXTENSIONS, subtitles, exportMarkdown, speakerText } from './domain';
import { jobProgressLabel } from './progress';
import { DEFAULT_DIALOGUE_OPTIONS, type DialogueOptions } from './dialogues';
import { installMcpServer, mcpNodePath, mcpSetup, type McpClient } from './mcp-setup';

type Message = { type: string; id?: string; name?: string; collectionId?: string; query?: string; text?: string; revision?: number; format?: string; speakerId?: string; segmentId?: string; key?: string; value?: unknown };
interface Editor { panel: vscode.WebviewPanel; revision: number }

export async function activate(context: vscode.ExtensionContext): Promise<void> {
  setLocale(vscode.workspace.getConfiguration('devTranscription').get('interfaceLanguage', 'en'));
  const root = context.globalStorageUri.fsPath;
  const store = new LibraryStore(path.join(root, 'library'));
  await store.init();
  const output = vscode.window.createOutputChannel('Dev Transcription');
  const bundledMcp = path.join(context.extensionPath, 'dist', 'mcp.cjs');
  const installedMcp = path.join(root, 'mcp.cjs');
  void installMcpServer(bundledMcp, installedMcp, true).catch(error => output.appendLine(String(error)));
  const engine = new Engine(context.extensionPath, root, output);
  const editors = new Map<string, Editor>();
  const closing = new Map<string, Promise<void>>();
  const status = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 50);
  status.command = 'devTranscription.library.focus';
  const report = (error: unknown) => {
    if (error instanceof Cancelled) return;
    const message = error instanceof Error ? error.message : String(error);
    output.appendLine(message);
    void vscode.window.showErrorMessage(`Dev Transcription: ${localizeError(error).slice(-650)}`, t('viewLog')).then(choice => { if (choice) output.show(); });
  };
  let sidebar: vscode.WebviewView | undefined;
  let settingsPanel: vscode.WebviewPanel | undefined;
  let disposed = false;
  let refreshTimer: NodeJS.Timeout | undefined;
  let refreshProgressOnly = true;
  let searchVersion = 0;
  const queue = new TranscriptionQueue(store, engine, completed => {
    if (disposed) return;
    if (completed) void detail(completed).catch(report);
    scheduleRefresh(true);
  }, report, async (title, error) => {
    const gpu = t('retryGpu'), cpu = t('continueCpu');
    const answer = await vscode.window.showWarningMessage(t(/out of memory/i.test(error) ? 'gpuOutOfMemory' : 'gpuFailed', { title }), gpu, cpu);
    return answer === gpu ? 'gpu' : answer === cpu ? 'cpu' : undefined;
  });
  async function library(progressOnly = false): Promise<void> {
    if (disposed) return;
    const state = { collections: await store.collections(), videos: await store.videos(), jobs: queue.snapshot() };
    await sidebar?.webview.postMessage({ type: 'library', locale: locale(), state, progressOnly, options: engine.options(), ready: await engine.ready() });
    for (const [id, editor] of editors) void editor.panel.webview.postMessage({ type: 'job', locale: locale(), job: state.jobs.find(j => j.id === id) ?? null });
    if (state.jobs.length) {
      const active = state.jobs.find(j => j.state === 'running');
      status.text = `$(sync~spin) ${active ? jobProgressLabel(active) : t('transcription')} · ${state.jobs.length}`;
      status.tooltip = active ? localizeMessage(active.message) : undefined;
      status.show();
    } else status.hide();
  }
  function scheduleRefresh(progressOnly = false): void {
    refreshProgressOnly &&= progressOnly;
    if (refreshTimer) return;
    refreshTimer = setTimeout(() => {
      refreshTimer = undefined;
      const progressOnly = refreshProgressOnly;
      refreshProgressOnly = true;
      void library(progressOnly).catch(report);
    }, 150);
  }
  function readingOptions(): DialogueOptions {
    const c = vscode.workspace.getConfiguration('devTranscription');
    return { groupDialogues: c.get('groupDialogues', DEFAULT_DIALOGUE_OPTIONS.groupDialogues), dialogueGapSeconds: c.get('dialogueGapSeconds', DEFAULT_DIALOGUE_OPTIONS.dialogueGapSeconds), dialogueMaxSeconds: c.get('dialogueMaxSeconds', DEFAULT_DIALOGUE_OPTIONS.dialogueMaxSeconds) };
  }
  async function detail(id: string): Promise<void> {
    const editor = editors.get(id);
    if (!editor) return;
    const video = await store.video(id);
    editor.panel.title = video.title;
    await editor.panel.webview.postMessage({ type: 'detail', locale: locale(), video, transcript: await store.transcript(id), text: await store.text(id), revision: editor.revision, job: queue.snapshot().find(j => j.id === id) ?? null, readingOptions: readingOptions(), media: editor.panel.webview.asWebviewUri(vscode.Uri.file(await store.source(id))).toString() });
  }
  function bind(webview: vscode.Webview, handler: (m: Message) => Promise<void>, local: vscode.Disposable[]): () => Promise<void> {
    let chain: Promise<void> = Promise.resolve();
    local.push(webview.onDidReceiveMessage((raw: unknown) => {
      if (!raw || typeof raw !== 'object' || typeof (raw as Message).type !== 'string') return;
      const m = raw as Message;
      if (['id', 'name', 'collectionId', 'query', 'text', 'format', 'speakerId', 'segmentId'].some(key => (m as unknown as Record<string, unknown>)[key] !== undefined && typeof (m as unknown as Record<string, unknown>)[key] !== 'string')) return;
      chain = chain.then(() => handler(m)).catch(error => {
        void webview.postMessage({ type: 'error', message: localizeError(error).slice(-1200) });
        report(error);
      });
    }));
    return () => chain;
  }
  function html(webview: vscode.Webview, page: 'library' | 'editor' | 'settings'): string {
    const nonce = randomBytes(20).toString('hex');
    const uri = (name: string) => webview.asWebviewUri(vscode.Uri.joinPath(context.extensionUri, 'dist', name)).toString();
    return `<!DOCTYPE html><html lang="${locale()}"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width, initial-scale=1.0"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src ${webview.cspSource} data:; media-src ${webview.cspSource}; style-src ${webview.cspSource}; script-src 'nonce-${nonce}';"><link rel="stylesheet" href="${uri('webview.css')}"><title>Dev Transcription</title></head><body data-page="${page}"><div id="app"></div><script nonce="${nonce}" src="${uri('webview.js')}"></script></body></html>`;
  }
  async function settingsData(): Promise<void> {
    await settingsPanel?.webview.postMessage({ type: 'settings', locale: locale(), options: engine.options(), readingOptions: readingOptions(), ready: await engine.ready(), pythonPath: vscode.workspace.getConfiguration('devTranscription').get('pythonPath', '') });
  }
  async function copyMcpSetup(): Promise<void> {
    const clients: (vscode.QuickPickItem & { client: McpClient })[] = [
      { label: 'Codex', client: 'codex' },
      { label: 'Claude Code', client: 'claude-code' },
      { label: 'Claude Desktop', client: 'claude-desktop' },
    ];
    const choice = await vscode.window.showQuickPick(clients, { placeHolder: t('mcpChooseClient') });
    if (!choice) return;
    const node = await mcpNodePath();
    await installMcpServer(bundledMcp, installedMcp);
    await vscode.env.clipboard.writeText(mcpSetup(choice.client, node, installedMcp, store.root));
    void vscode.window.showInformationMessage(t(choice.client === 'claude-desktop' ? 'mcpDesktopCopied' : 'mcpCommandCopied'));
  }
  async function showSettings(): Promise<void> {
    if (settingsPanel) { settingsPanel.reveal(); await settingsData(); return; }
    const panel = vscode.window.createWebviewPanel('devTranscription.settings', t('settingsTitle'), vscode.ViewColumn.One, { enableScripts: true, retainContextWhenHidden: true, localResourceRoots: [vscode.Uri.joinPath(context.extensionUri, 'dist')] });
    settingsPanel = panel;
    const local: vscode.Disposable[] = [];
    bind(panel.webview, async m => {
      switch (m.type) {
        case 'ready': await settingsData(); break;
        case 'setting': {
          const allowed: Record<string, (v: unknown) => boolean> = {
            interfaceLanguage: v => v === 'en' || v === 'es',
            model: v => ['large-v3', 'turbo', 'medium', 'small', 'base', 'tiny'].includes(String(v)),
            device: v => ['auto', 'cpu', 'cuda'].includes(String(v)),
            language: v => ['auto', 'es', 'en'].includes(String(v)),
            initialPrompt: v => typeof v === 'string' && v.length <= 4000,
            pythonPath: v => typeof v === 'string' && v.length <= 4096,
            offline: v => typeof v === 'boolean', diarization: v => typeof v === 'boolean',
            numSpeakers: v => typeof v === 'number' && Number.isInteger(v) && v >= 0 && v <= 30,
            speakerThreshold: v => typeof v === 'number' && Number.isFinite(v) && v >= 0.1 && v <= 0.95,
            groupDialogues: v => typeof v === 'boolean',
            dialogueGapSeconds: v => typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= 30,
            dialogueMaxSeconds: v => typeof v === 'number' && Number.isFinite(v) && v >= 5 && v <= 300,
          };
          if (!m.key || !Object.hasOwn(allowed, m.key) || !allowed[m.key]!(m.value)) throw new LocalizedError('invalidSetting');
          await vscode.workspace.getConfiguration('devTranscription').update(m.key, m.value, vscode.ConfigurationTarget.Global);
          await settingsData();
          break;
        }
        case 'setup': await engine.setup(); await settingsData(); await library(); break;
        case 'download': await engine.downloadModel(); await settingsData(); break;
        case 'storage': await vscode.commands.executeCommand('revealFileInOS', vscode.Uri.file(store.root)); break;
        case 'mcpSetup': await copyMcpSetup(); break;
        case 'logs': output.show(); break;
        case 'nativeSettings': await vscode.commands.executeCommand('workbench.action.openSettings', '@ext:raide.dev-transcription'); break;
      }
    }, local);
    panel.onDidDispose(() => { settingsPanel = undefined; for (const d of local) d.dispose(); });
    panel.webview.html = html(panel.webview, 'settings');
  }
  async function openVideo(id: string): Promise<void> {
    await closing.get(id);
    const existing = editors.get(id);
    if (existing) { existing.panel.reveal(); return; }
    const video = await store.video(id);
    const panel = vscode.window.createWebviewPanel('devTranscription.video', video.title, vscode.ViewColumn.One, {
      enableScripts: true, retainContextWhenHidden: true,
      localResourceRoots: [vscode.Uri.joinPath(context.extensionUri, 'dist'), vscode.Uri.file(store.videoDir(id))]
    });
    const editor: Editor = { panel, revision: 0 };
    editors.set(id, editor);
    panel.iconPath = vscode.Uri.joinPath(context.extensionUri, 'media', 'dev-transcription.svg');
    const local: vscode.Disposable[] = [];
    const drainMessages = bind(panel.webview, async m => {
      switch (m.type) {
        case 'ready': await detail(id); break;
        case 'save': {
          if (typeof m.text !== 'string' || !Number.isSafeInteger(m.revision) || m.revision! < 1) return;
          if (queue.has(id)) throw new LocalizedError('waitToEdit');
          // Accepted saves finish even if the panel closes before disk IO completes.
          if (m.revision! <= editor.revision) return;
          await store.saveText(id, m.text);
          editor.revision = m.revision!;
          await panel.webview.postMessage({ type: 'saved', revision: m.revision });
          break;
        }
        case 'transcribe': await transcribe(id); break;
        case 'groupDialogues': {
          if (typeof m.value !== 'boolean') return;
          await vscode.workspace.getConfiguration('devTranscription').update('groupDialogues', m.value, vscode.ConfigurationTarget.Global);
          break;
        }
        case 'renameSpeaker': case 'addSpeaker': case 'assignSpeaker': {
          if (queue.has(id)) throw new LocalizedError('waitToEditSpeakers');
          if (m.type === 'renameSpeaker' && m.speakerId && m.name) await store.renameSpeaker(id, m.speakerId, m.name);
          if (m.type === 'addSpeaker' && m.name) await store.addSpeaker(id, m.name);
          if (m.type === 'assignSpeaker' && m.speakerId && m.segmentId) await store.assignSpeaker(id, m.segmentId, m.speakerId);
          await detail(id);
          break;
        }
        case 'cancel': queue.cancel(id); break;
        case 'export': await exportVideo(id, m.format ?? 'md'); break;
        case 'external': {
          const source = vscode.Uri.file(await store.source(id));
          if (!await vscode.env.openExternal(source)) throw new LocalizedError('openPlayerFailed');
          break;
        }
        case 'reveal': await vscode.commands.executeCommand('revealFileInOS', vscode.Uri.file(store.videoDir(id))); break;
        case 'logs': output.show(); break;
      }
    }, local);
    panel.onDidDispose(() => {
      editors.delete(id);
      for (const item of local) item.dispose();
      const pending = drainMessages();
      closing.set(id, pending);
      void pending.finally(() => { if (closing.get(id) === pending) closing.delete(id); });
    });
    panel.webview.html = html(panel.webview, 'editor');
  }
  async function chooseCollection(id?: string): Promise<string | undefined> {
    if (id) { await store.collection(id); return id; }
    const collections = await store.collections();
    if (!collections.length) return (await store.createCollection(t('general'))).id;
    if (collections.length === 1) return collections[0]!.id;
    return (await vscode.window.showQuickPick(collections.map(c => ({ label: c.name, id: c.id })), { title: t('importIntoCollection') }))?.id;
  }
  async function importVideos(id?: string): Promise<void> {
    const collectionId = await chooseCollection(id);
    if (!collectionId) return;
    const files = await vscode.window.showOpenDialog({ canSelectMany: true, canSelectFiles: true, canSelectFolders: false, title: t('importDialog'), filters: { Videos: VIDEO_EXTENSIONS } });
    if (!files?.length) return;
    await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: t('copyingVideos'), cancellable: true }, async (progress, token) => {
      const errors: string[] = [];
      for (const [index, file] of files.entries()) {
        if (token.isCancellationRequested) break;
        progress.report({ message: `${index + 1}/${files.length} · ${path.basename(file.fsPath)}`, increment: 100 / files.length });
        try { await store.importVideo(collectionId, file.fsPath); } catch (error) { errors.push(`${path.basename(file.fsPath)}: ${String(error)}`); }
        scheduleRefresh();
      }
      if (errors.length) throw new Error(errors.join('\n'));
    });
    await library();
  }
  let preparing: Promise<void> | undefined;
  async function ensureEngine(): Promise<void> {
    if (preparing) return preparing;
    if (await engine.ready()) return;
    preparing = engine.setup();
    try { await preparing; } finally { preparing = undefined; await library(); }
  }
  async function transcribe(id: string): Promise<void> {
    if (queue.has(id)) return;
    if (await store.text(id)) {
      const answer = await vscode.window.showWarningMessage(t('regenerateWarning'), { modal: true }, t('regenerate'));
      if (!answer) return;
    }
    await ensureEngine();
    await queue.add(id);
  }
  async function exportVideo(id: string, format: string): Promise<void> {
    const video = await store.video(id);
    let text: string;
    if (format === 'md') text = exportMarkdown(await store.text(id), await store.transcript(id));
    else {
      const transcript = await store.transcript(id);
      if (!transcript) throw new LocalizedError('transcriptRequired');
      if (format === 'srt' || format === 'vtt') text = subtitles(transcript, format);
      else if (format === 'txt') text = transcript.segments.map(s => speakerText(transcript, s)).join('\n') + '\n';
      else if (format === 'json') text = JSON.stringify(transcript, null, 2);
      else throw new LocalizedError('invalidExport');
    }
    if (!text) throw new LocalizedError('nothingToExport');
    const name = video.title.replace(/[<>:"/\\|?*\x00-\x1f]/g, '_').slice(0, 100) || 'transcript';
    const target = await vscode.window.showSaveDialog({ defaultUri: vscode.Uri.file(path.join(homedir(), `${name}.${format}`)), filters: { [format.toUpperCase()]: [format] }, title: format === 'md' ? t('exportEdited') : t('exportRecognition') });
    if (!target) return;
    const resolved = path.resolve(target.fsPath);
    const relative = path.relative(path.resolve(root), resolved);
    if (!relative || (!relative.startsWith('..' + path.sep) && relative !== '..' && !path.isAbsolute(relative))) throw new LocalizedError('exportOutsideStorage');
    await vscode.workspace.fs.writeFile(target, Buffer.from(text, 'utf8'));
    void vscode.window.showInformationMessage(t('exported', { name: path.basename(target.fsPath) }));
  }
  async function sidebarMessage(m: Message): Promise<void> {
    switch (m.type) {
      case 'ready': case 'refresh': await library(); break;
      case 'import': await importVideos(m.collectionId); break;
      case 'createCollection': if (m.name) { await store.createCollection(m.name); await library(); } break;
      case 'renameCollection': if (m.id && m.name) { await store.renameCollection(m.id, m.name); await library(); } break;
      case 'deleteCollection': if (m.id) { await store.removeEmptyCollection(m.id); await library(); } break;
      case 'open': if (m.id) await openVideo(m.id); break;
      case 'rename': if (m.id && m.name) { await store.updateVideo(m.id, { title: m.name }); await detail(m.id); await library(); } break;
      case 'move': if (m.id && m.collectionId) { await store.updateVideo(m.id, { collectionId: m.collectionId }); await library(); } break;
      case 'delete': if (m.id) {
        if (queue.has(m.id)) throw new LocalizedError('cancelBeforeDelete');
        const video = await store.video(m.id);
        const answer = await vscode.window.showWarningMessage(t('deleteWarning', { title: video.title }), { modal: true }, t('delete'));
        if (!answer) return;
        editors.get(m.id)?.panel.dispose();
        await closing.get(m.id);
        await vscode.workspace.fs.delete(vscode.Uri.file(store.videoDir(m.id)), { recursive: true, useTrash: true });
        await library();
        break;
      } break;
      case 'transcribe': if (m.id) await transcribe(m.id); break;
      case 'transcribeCollection': if (m.id) {
        const videos = (await store.videos()).filter(v => v.collectionId === m.id && !v.transcribedAt && !queue.has(v.id));
        if (!videos.length) { void vscode.window.showInformationMessage(t('noPendingVideos')); return; }
        await ensureEngine();
        for (const v of videos) {
          if (!await store.text(v.id)) await queue.add(v.id);
        }
        break;
      } break;
      case 'cancel': if (m.id) queue.cancel(m.id); break;
      case 'search': {
        const version = ++searchVersion;
        const matches = await store.search((m.query ?? '').slice(0, 1000));
        if (version === searchVersion) await sidebar?.webview.postMessage({ type: 'search', query: m.query, matches });
        break;
      }
      case 'setup': await engine.setup(); await library(); break;
      case 'download': await engine.downloadModel(); break;
      case 'storage': await vscode.commands.executeCommand('revealFileInOS', vscode.Uri.file(store.root)); break;
      case 'settings': await showSettings(); break;
      case 'logs': output.show(); break;
    }
  }
  context.subscriptions.push(output, engine, queue, status,
    vscode.window.registerWebviewViewProvider('devTranscription.library', {
      resolveWebviewView(view) {
        sidebar = view;
        view.webview.options = { enableScripts: true, localResourceRoots: [vscode.Uri.joinPath(context.extensionUri, 'dist')] };
        const local: vscode.Disposable[] = [];
        bind(view.webview, sidebarMessage, local);
        view.onDidDispose(() => { if (sidebar === view) sidebar = undefined; for (const item of local) item.dispose(); });
        view.webview.html = html(view.webview, 'library');
      }
    }, { webviewOptions: { retainContextWhenHidden: true } }),
    vscode.workspace.onDidChangeConfiguration(e => { if (e.affectsConfiguration('devTranscription')) {
      setLocale(vscode.workspace.getConfiguration('devTranscription').get('interfaceLanguage', 'en'));
      if (settingsPanel) settingsPanel.title = t('settingsTitle');
      scheduleRefresh(); void settingsData().catch(report);
      for (const editor of editors.values()) void editor.panel.webview.postMessage({ type: 'readingOptions', locale: locale(), options: readingOptions() });
    } }),
    { dispose() { disposed = true; if (refreshTimer) clearTimeout(refreshTimer); settingsPanel?.dispose(); for (const e of editors.values()) e.panel.dispose(); } }
  );
  const command = (name: string, action: () => Promise<unknown> | unknown) => context.subscriptions.push(vscode.commands.registerCommand(`devTranscription.${name}`, async () => { try { await action(); } catch (e) { report(e); } }));
  command('import', () => importVideos());
  command('collection', async () => {
    await vscode.commands.executeCommand('devTranscription.library.focus');
    await sidebar?.webview.postMessage({ type: 'composeCollection' });
  });
  command('refresh', library);
  command('setup', async () => { await engine.setup(); await library(); });
  command('downloadModel', () => engine.downloadModel());
  command('storage', () => vscode.commands.executeCommand('revealFileInOS', vscode.Uri.file(store.root)));
  command('settings', showSettings);
  command('mcpSetup', copyMcpSetup);
  command('logs', () => output.show());
}
