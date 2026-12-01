'use strict';
const { app, BrowserWindow, WebContentsView, Menu, session, dialog, shell, desktopCapturer, ipcMain, screen, safeStorage } = require('electron');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const { spawn } = require('node:child_process');
const policy = require('./policy.cjs');
const { PlatformTabs } = require('./platform-tabs.cjs');
const { DetachedTab } = require('./detached-tab.cjs');
const { TeacherTheoryWindows } = require('./teacher-theory-window.cjs');
const { openStudentWindow } = require('./student-window.cjs');
const { Downloads, NativeDownloadRequests } = require('./downloads.cjs');
const { TeacherCredentials } = require('./credentials.cjs');
const { imageContextMenu } = require('./image-context-menu.cjs');
const { TeacherAppUpdates, readRecorderBusy } = require('./updates.cjs');
const { pathToFileURL } = require('node:url');
const { RecordingPrivacy, readRecording } = require('./recording-privacy.cjs');
const { routeEditingShortcuts } = require('./editing-shortcuts.cjs');
let privacyObs;
const recordingPrivacy = new RecordingPrivacy({
  isRecording: readRecording,
  getObs: async () => {
    if (!privacyObs) {
      const filename = path.join(app.getPath('home'), 'Ivan100Recorder', 'app', 'obs.mjs');
      const { ObsClient } = await import(pathToFileURL(filename).href);
      privacyObs = new ObsClient();
    }
    return privacyObs;
  },
});
const TITLE = 'IVAN100 Учитель';
const TOOLBAR_HEIGHT = 42;
const SHELL_PAGE = path.join(__dirname, 'ui/shell.html');
const PICKER_PAGE = path.join(__dirname, 'ui/sharing.html');
const PANEL_PAGE = path.join(__dirname, 'ui/panel.html');
const DETACHED_PAGE = path.join(__dirname,'ui/detached.html');
const detachedTabs = new Map();
const icon = path.join(__dirname, 'assets/icon.png');
let mainWindow, platformView, platformTabs, recorderWindow, platformSession, utilityWindow, downloads, credentials, updates;
let panelKind = 'downloads', panelOpen = false;
let state = { version: app.getVersion(), page: 'loading', recorderReady: false, download: '' };
let settings = {}, recorderOpening = null;
const pickers = new Map();
const configuredSessions = new Set();
const ownedWebContents = new Set();
let workDisplay;
let htmlFullscreenView;
const nativeDownloads = new NativeDownloadRequests(ownedPlatform);
const teacherTheoryWindows=new TeacherTheoryWindows({BrowserWindow,session:()=>platformSession,preload:path.join(__dirname,'platform-preload.cjs'),icon,guard:guardWebContents,placement:()=>{
  const displays=screen.getAllDisplays(),current=screen.getDisplayMatching(mainWindow.getBounds()),other=displays.find(display=>display.id!==current.id);
  if(!other)return windowPlacement(900,850);
  const area=other.workArea;return {x:area.x+24,y:area.y+24,width:Math.min(900,area.width-48),height:Math.min(850,area.height-48)};
}});
function windowPlacement(width, height) {
  if (!workDisplay) return { width, height };
  const area = workDisplay.workArea;
  return { x: area.x + 24, y: area.y + 24, width: Math.min(width, area.width - 48), height: Math.min(height, area.height - 48) };
}

app.setName(TITLE);
app.setAppUserModelId('ru.ivan100.teacher');
// Development and tests use a separate profile; never borrow a browser login.
app.setPath('userData', path.join(app.getPath('appData'), app.isPackaged ? 'IVAN100 Teacher' : process.argv.includes('--qa-profile') ? 'IVAN100 Teacher QA 011' : 'IVAN100 Teacher Dev'));
if (!app.requestSingleInstanceLock()) app.quit();
else {
  app.on('second-instance', () => { if (mainWindow) { if (mainWindow.isMinimized()) mainWindow.restore(); mainWindow.show(); mainWindow.focus(); } });
  app.whenReady().then(start).catch(() => { dialog.showErrorBox(TITLE, 'Не удалось запустить приложение. Попробуйте открыть его снова.'); app.quit(); });
}
app.on('window-all-closed', () => app.quit());
app.on('before-quit', event => {
  if (updates?.deferQuit(event)) return;
  updates?.stop();
  recordingPrivacy.stop();
  utilityWindow?.destroy(); for (const entry of pickers.values()) entry.window.close();
});

function settingsFile() { return path.join(app.getPath('userData'), 'preferences.json'); }
function saveSettings() {
  try { fs.mkdirSync(app.getPath('userData'), { recursive: true }); fs.writeFileSync(settingsFile(), JSON.stringify(settings)); } catch { /* An unwritable profile must not crash a lesson. */ }
}
function updateState(changes) {
  state = { ...state, ...changes };
  if (Object.hasOwn(changes, 'update')) updateBounds();
  if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('shell:state-update', state);
}
function validShell(event) {
  return mainWindow && event.sender === mainWindow.webContents && event.senderFrame === event.sender.mainFrame && policy.isLocalPage(event.senderFrame.url, SHELL_PAGE);
}
function pickerFor(event) {
  const entry = pickers.get(event.sender.id);
  return entry && event.senderFrame === event.sender.mainFrame && policy.isLocalPage(event.senderFrame.url, PICKER_PAGE) ? entry : null;
}
function trustedRequester(contents, requestUrl, isMainFrame) {
  return contents && !contents.isDestroyed() && ownedWebContents.has(contents.id) && policy.canRequestPermission(contents.getURL(), requestUrl, isMainFrame);
}
function ownedPlatform(contents) {
  return !!contents && !contents.isDestroyed() && ownedWebContents.has(contents.id) && policy.isPlatform(contents.getURL());
}
function showUpdateNotice() { return ['available', 'waiting', 'downloading', 'ready', 'installing'].includes(state.update?.status) || (state.update?.status === 'error' && Boolean(state.update?.version)); }
function updateBounds() {
  if (!mainWindow || !platformView) return;
  const [width, height] = mainWindow.getContentSize();
  const offset = mainWindow.isFullScreen() ? 0 : TOOLBAR_HEIGHT + (showUpdateNotice() ? 64 : 0);
  platformTabs?.setBounds({ x: 0, y: offset, width, height: Math.max(0, height - offset) });
  const content = mainWindow.getContentBounds();
  utilityWindow?.setBounds({ x: content.x + Math.max(0, width - 438), y: content.y + offset + 8, width: Math.min(430, width), height: Math.max(1, Math.min(610, height - offset - 16)) });
}
function panelState() { return { kind: panelKind, downloads: downloads.list(), accounts: credentials.list() }; }
function pushPanel() { if (utilityWindow && !utilityWindow.isDestroyed()) utilityWindow.webContents.send('panel:update', panelState()); }
function showPanel(kind) { panelKind = kind; panelOpen = true; utilityWindow?.showInactive(); pushPanel(); }
function closePanel() { panelOpen = false; utilityWindow?.hide(); void recordingPrivacy.set('accounts', false).catch(() => {}); }
async function toggleUtilityPanel(kind) {
  if (panelOpen && panelKind === kind) { closePanel(); return; }
  if (kind === 'accounts') await recordingPrivacy.set('accounts', true);
  showPanel(kind);
}
function openToolsMenu(anchor) {
  const [width] = mainWindow.getContentSize();
  const x = Number.isFinite(anchor) ? Math.min(width, Math.max(0, Math.round(anchor))) : width;
  const sent = state.downloadCount ? ' · ' + state.downloadCount : '';
  Menu.buildFromTemplate([
    { label: 'Загрузки' + sent, click: () => void toggleUtilityPanel('downloads') },
    { label: 'Сохранённые входы', click: () => void toggleUtilityPanel('accounts').catch(error => {
      void dialog.showMessageBox(mainWindow, { message: error.message, buttons: ['ОК'] });
    }) },
    { type: 'separator' },
    { label: 'Обновления приложения', click: () => mainWindow.webContents.send('shell:show-updates') },
    { label: 'Справка', click: () => mainWindow.webContents.send('shell:show-help') },
  ]).popup({ window: mainWindow, x, y: TOOLBAR_HEIGHT });
}
function validPanel(event) { return utilityWindow && event.sender === utilityWindow.webContents && event.senderFrame === event.sender.mainFrame && policy.isLocalPage(event.senderFrame.url, PANEL_PAGE); }
function validPlatformEvent(event) { return ownedPlatform(event.sender) && event.senderFrame === event.sender.mainFrame; }
function detachedForContents(contents){return [...detachedTabs.values()].find(host=>host.tab.view.webContents===contents);}
function detachedForEvent(event){const host=detachedTabs.get(event.sender.id);return host&&event.senderFrame===event.sender.mainFrame&&policy.isLocalPage(event.senderFrame.url,DETACHED_PAGE)?host:null;}
async function detachPlatformTab(id,dragged=false){
  const original=platformTabs.localTabs.find(tab=>tab.id===String(id));if(!original)return;
  const point=screen.getCursorScreenPoint(),bounds=mainWindow.getBounds();
  if(dragged&&point.x>=bounds.x&&point.x<bounds.x+bounds.width&&point.y>=bounds.y&&point.y<bounds.y+bounds.height)return;
  if(platformTabs.localTabs.length===1)await platformTabs.add();
  const area=screen.getDisplayNearestPoint(point).workArea,width=Math.min(1180,area.width),height=Math.min(820,area.height);
  const window=new BrowserWindow({title:'IVAN100 · отдельное окно',show:false,x:Math.max(area.x,Math.min(point.x-180,area.x+area.width-width)),y:Math.max(area.y,Math.min(point.y-20,area.y+area.height-height)),width,height,minWidth:640,minHeight:480,icon,backgroundColor:'#f7f7fd',autoHideMenuBar:true,webPreferences:{sandbox:true,contextIsolation:true,nodeIntegration:false,partition:'shell',preload:path.join(__dirname,'detached-preload.cjs')}});
  window.webContents.setWindowOpenHandler(()=>({action:'deny'}));window.webContents.on('will-navigate',event=>event.preventDefault());
  let tab,host;
  try{
    await window.loadFile(DETACHED_PAGE);
    tab=await platformTabs.detachTab(id);if(!tab){window.destroy();return;}
    host=new DetachedTab({window,tab,tabs:platformTabs,onDisposed:()=>detachedTabs.delete(window.webContents.id)});
    detachedTabs.set(window.webContents.id,host);host.render();window.show();tab.view.webContents.focus();
  }catch(error){
    if(host)await host.returnToTabs();else{if(tab?.detached)await platformTabs.restoreTab(tab);if(!window.isDestroyed())window.destroy();}
    throw error;
  }
}
async function loadCabinet(url = policy.PLATFORM_URL) {
  if (!platformTabs?.active) return;
  return platformTabs.load(platformTabs.active, url);
}
function createPlatformView() {
  const view = new WebContentsView({ webPreferences: { session: platformSession, sandbox: true, contextIsolation: true, nodeIntegration: false, spellcheck: true, backgroundThrottling: false, preload: path.join(__dirname, 'platform-preload.cjs') } });
  const contents = view.webContents;
  guardWebContents(contents, 'platform');
  view.setBackgroundColor('#f7f7fd');
  contents.on('enter-html-full-screen', () => { const detached=detachedForContents(contents);if(detached)detached.window.setFullScreen(true);else if (platformView === view) { htmlFullscreenView = view; mainWindow.setFullScreen(true); } });
  contents.on('leave-html-full-screen', () => { const detached=detachedForContents(contents);if(detached)detached.window.setFullScreen(false);else if (htmlFullscreenView === view) { htmlFullscreenView = null; mainWindow.setFullScreen(false); } });
  contents.on('will-prevent-unload', () => {
    void dialog.showMessageBox(detachedForContents(contents)?.window||mainWindow, { title: 'Закрыть вкладку?', type: 'question', message: 'На вкладке могут оставаться несохранённые изменения.', buttons: ['Оставить открытой', 'Закрыть вкладку'], defaultId: 0, cancelId: 0, noLink: true }).then(result => {
      if (result.response === 1 && !contents.isDestroyed()) contents.close({ waitForBeforeUnload: false });
    });
  });
  if (!app.isPackaged) contents.on('console-message', event => { if (event.level === 'error') console.error('[cabinet]', event.message.slice(0, 300)); });
  return view;
}
async function tabAction(action, value) {
  try {
    const focused=[...detachedTabs.values()].find(host=>host.window===BrowserWindow.getFocusedWindow());
    if(action==='tab-detach'||action==='tab-detach-drag')return await detachPlatformTab(value,action==='tab-detach-drag');
    if (action === 'tab-menu') {
      if (!platformTabs.localTabs.some(tab => tab.id === String(value))) return;
      Menu.buildFromTemplate([
        { label: 'Дублировать вкладку',
          enabled: platformTabs.tabs.length < platformTabs.maxTabs && Boolean(platformTabs.duplicateSource(value)),
          click: () => void tabAction('tab-duplicate', value) },
        { label: 'Перенести в отдельное окно', click: () => void tabAction('tab-detach', value) },
      ]).popup({ window: mainWindow });
      return;
    }
    if (action === 'tab-duplicate') return await platformTabs.duplicate(value);
    if(action==='tab-reload'&&focused)return await focused.reload();
    if(action==='tab-close'&&value==null&&focused)return focused.close();
    if (action === 'tab-new') return await platformTabs.add();
    if (action === 'tab-new-url') return await platformTabs.add(value);
    if (action === 'tab-select') return await platformTabs.activate(value);
    if (action === 'tab-close') return platformTabs.close(value??platformTabs.activeId);
    if (action === 'tab-next') return await platformTabs.step(1);
    if (action === 'tab-previous') return await platformTabs.step(-1);
    if (action === 'tab-reload') return await platformTabs.reload();
  } catch (error) { await dialog.showMessageBox(mainWindow, { title: 'Вкладки платформы', message: error.message?.startsWith('Открыто 12') ? error.message : 'Не удалось переключить вкладку. Если идёт запись, проверьте подключение пульта к OBS; затем повторите.', buttons: ['ОК'] }); }
}

function guardWebContents(contents, kind) {
  routeEditingShortcuts(contents);
  ownedWebContents.add(contents.id);
  contents.once('destroyed', () => ownedWebContents.delete(contents.id));
  const allowed = url => kind === 'recorder' ? policy.isRecorder(url) : policy.isPlatform(url) || policy.isPlatformBlob(url);
  contents.on('will-attach-webview', event => event.preventDefault());
  contents.on('will-navigate', (event, url) => { if (!allowed(url)) event.preventDefault(); });
  contents.on('will-redirect', (event, url) => { if (!allowed(url)) event.preventDefault(); });
  contents.on('will-frame-navigate', event => {
    if (event.isMainFrame && !allowed(event.url)) {
      event.preventDefault();
      if (policy.isWorkbookHelper(event.url) && !ownedPlatform(contents)) return;
      void openLink(event.url);
    }
  });
  contents.setWindowOpenHandler(({ url, referrer }) => {
    if (policy.isWorkbookHelper(url) && (!ownedPlatform(contents) || !policy.isPlatform(referrer?.url))) return { action: 'deny' };
    void openLink(url); return { action: 'deny' };
  });
  contents.on('page-title-updated', event => event.preventDefault());
  contents.on('context-menu', (_event, params) => {
    const template = imageContextMenu(contents, params, async (source, url) => {
      try {
        if (policy.isUploadedFile(url)) {
          const page = source.getURL();
          const token = await source.executeJavaScript("(()=>{try{return JSON.parse(localStorage.getItem('ege_user_session'))?.authToken||'';}catch{return '';}})()");
          if (!source.isDestroyed() && source.getURL() === page) await nativeDownloads.file(source, url, '', token);
        } else nativeDownloads.request(source, url);
      } catch { void dialog.showMessageBox(mainWindow, { title: 'Загрузки', message: 'Не удалось скачать изображение. Откройте его снова и повторите.', buttons: ['ОК'] }); }
    });
    if (template.length) Menu.buildFromTemplate(template).popup({ window: BrowserWindow.fromWebContents(contents) || mainWindow });
  });
}
async function openLink(url) {
  const type = policy.classifyNavigation(url);
  if (type === 'workbook-helper') return shell.openExternal(url).catch(() => dialog.showMessageBox(mainWindow, { title: 'Excel / LibreOffice', message: 'Не удалось открыть помощник таблиц. Проверьте, что помощник Excel / LibreOffice установлен, и повторите.', buttons: ['ОК'] }));
  if (type === 'recorder') return openRecorder(new URL(url).pathname + new URL(url).hash).catch(() => dialog.showMessageBox(mainWindow, { title: 'Пульт записи', message: 'Не удалось открыть пульт. Проверьте, что помощник запущен, и повторите.', buttons: ['ОК'] }));
  if (type === 'platform') {
    if (policy.isPlatform(url) && !policy.isPlatformBlob(url) && !policy.isUploadedFile(url)) return tabAction('tab-new-url', url);
    const child = new BrowserWindow({ title: TITLE, ...windowPlacement(1180, 820), icon, autoHideMenuBar: true, webPreferences: { session: platformSession, sandbox: true, contextIsolation: true, nodeIntegration: false } });
    await recordingPrivacy.set(`platform-child-${child.id}`, true);
    guardWebContents(child.webContents, 'platform');
    child.on('closed', () => { void recordingPrivacy.set(`platform-child-${child.id}`, false).catch(() => {}); });
    await child.loadURL(url).catch(() => dialog.showMessageBox(child, { message: 'Не удалось открыть страницу. Проверьте интернет.', buttons: ['Закрыть'] }));
    return;
  }
  if (type === 'external') await shell.openExternal(url).catch(() => {});
}

function configurePlatformSession(ses) {
  if (configuredSessions.has(ses)) return;
  configuredSessions.add(ses);
  // Present the embedded player with the actual Chromium version, without shell product tokens.
  ses.setUserAgent(policy.browserUserAgent(app.userAgentFallback));
  ses.setPermissionCheckHandler((contents, permission, origin, details) => {
    if (permission === 'fullscreen') return ownedPlatform(contents);
    if (!trustedRequester(contents, details.requestingUrl || origin, details.isMainFrame)) return false;
    if (['fullscreen', 'clipboard-sanitized-write', 'display-capture', 'speaker-selection'].includes(permission)) return true;
    if (permission === 'media') {
      const key = details.mediaType === 'video' ? 'video' : details.mediaType === 'audio' ? 'audio' : null;
      return key ? settings[key] === true : settings.audio === true && settings.video === true;
    }
    return permission === 'notifications' && settings.notifications === true;
  });
  ses.setPermissionRequestHandler(async (contents, permission, callback, details) => {
    if (permission === 'fullscreen') return callback(ownedPlatform(contents));
    if (!trustedRequester(contents, details.requestingUrl, details.isMainFrame)) return callback(false);
    if (['fullscreen', 'clipboard-sanitized-write', 'display-capture', 'speaker-selection'].includes(permission)) return callback(true);
    // Chromium requests display capture as "media" with an empty mediaTypes
    // array before invoking the display handler. It still requires the trusted
    // main frame, a user gesture and an explicit source choice in our picker.
    if (permission === 'media' && Array.isArray(details.mediaTypes) && details.mediaTypes.length === 0) return callback(true);
    const types = permission === 'media' ? details.mediaTypes?.filter(t => ['audio', 'video'].includes(t)) : permission === 'notifications' ? ['notifications'] : [];
    if (!types?.length) return callback(false);
    if (types.every(type => settings[type] === true)) return callback(true);
    const labels = types.map(type => ({ audio: 'микрофон', video: 'камеру', notifications: 'уведомления Windows' })[type]).join(' и ');
    try {
      const result = await dialog.showMessageBox(BrowserWindow.fromWebContents(contents) || mainWindow, { title: TITLE, type: 'question', message: `Разрешить платформе использовать ${labels}?`, detail: 'Разрешение действует только для ivan100.ru в этом приложении. Его можно сбросить в меню «Приложение».', buttons: ['Разрешить', 'Сейчас не разрешать'], defaultId: 0, cancelId: 1, noLink: true });
      if (!trustedRequester(contents, details.requestingUrl, details.isMainFrame)) return callback(false);
      if (result.response === 0) { types.forEach(type => { settings[type] = true; }); saveSettings(); }
      callback(result.response === 0);
    } catch { callback(false); }
  });
  ses.setDisplayMediaRequestHandler((request, callback) => {
    const contents = request.frame && require('electron').webContents.fromFrame(request.frame);
    if (!request.userGesture || !request.videoRequested || !request.frame || request.frame !== request.frame.top || !trustedRequester(contents, request.securityOrigin, true)) return callback({});
    void createSharingPicker(request, callback).catch(() => callback({}));
  });
  ses.on('will-download', (_event, item, contents) => {
    try {
      const request = nativeDownloads.consume(contents, item);
      if (!ownedPlatform(contents) || (!policy.canDownload(contents.getURL(), item.getInitiatorOrigin()) && !request)) { item.cancel(); return; }
      downloads.add(item, request?.name);
    } catch { item.cancel(); updateState({ download: 'Не удалось сохранить файл' }); }
  });
}

function recorderIsOnline() {
  return new Promise(resolve => {
    const request = http.get(policy.RECORDER_URL, response => { response.resume(); resolve(response.statusCode === 200); });
    request.setTimeout(1200, () => { request.destroy(); resolve(false); });
    request.on('error', () => resolve(false));
  });
}
async function ensureRecorder() {
  if (await recorderIsOnline()) { updateState({ recorderReady: true }); return true; }
  const starter = path.join(app.getPath('home'), 'Ivan100Recorder', 'app', 'background.vbs');
  if (!fs.existsSync(starter)) return false;
  // Only the already installed helper; never execute a path supplied by a website.
  const child = spawn(path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'wscript.exe'), [starter], { windowsHide: true, detached: true, stdio: 'ignore' });
  child.on('error', () => {}); child.unref();
  for (let attempt = 0; attempt < 12; attempt++) {
    await new Promise(resolve => setTimeout(resolve, 500));
    if (await recorderIsOnline()) { updateState({ recorderReady: true }); return true; }
  }
  return false;
}
async function openRecorder(route = '/') {
  // The recorder has its own window; opening its controls leaves the captured
  // cabinet and call unchanged. Only private sections inside the cabinet mask OBS.
  if (recorderOpening) return recorderOpening;
  recorderOpening = (async () => {
    if (!await ensureRecorder()) {
      updateState({ recorderReady: false });
      const { response } = await dialog.showMessageBox(mainWindow, { title: 'Пульт записи', message: 'Пульт пока недоступен на этом компьютере', detail: 'Скачайте помощник в разделе «Запись уроков» и пройдите мастер настройки. Установленные записи и настройки сохранятся.', buttons: ['Открыть установку и инструкцию', 'Позже'], defaultId: 0, cancelId: 1, noLink: true });
      if (response === 0) await openLink('https://ivan100.ru/?desktop=teacher&view=recording');
      return;
    }
    const url = new URL(route.startsWith('/') ? route : '/', policy.RECORDER_URL).href;
    if (!policy.isRecorder(url)) return;
    if (!recorderWindow || recorderWindow.isDestroyed()) {
      const helperSession = session.fromPartition('persist:recorder');
      const helperPermission = (contents, permission, url) => !!contents && ownedWebContents.has(contents.id) && policy.isRecorder(contents.getURL()) && policy.isRecorder(url) && ['clipboard-sanitized-write', 'fileSystem'].includes(permission);
      helperSession.setPermissionCheckHandler((contents, permission, origin, details) => helperPermission(contents, permission, details.requestingUrl || origin));
      helperSession.setPermissionRequestHandler((contents, permission, callback, details) => callback(helperPermission(contents, permission, details.requestingUrl)));
      recorderWindow = new BrowserWindow({ title: 'IVAN100 — Пульт записи', ...windowPlacement(1300, 880), icon, autoHideMenuBar: true, webPreferences: { session: helperSession, sandbox: true, contextIsolation: true, nodeIntegration: false } });
      guardWebContents(recorderWindow.webContents, 'recorder');
      recorderWindow.on('closed', () => { recorderWindow = null; });
    }
    if (recorderWindow.isMinimized()) recorderWindow.restore();
    recorderWindow.show(); recorderWindow.focus();
    await recorderWindow.loadURL(url).catch(() => dialog.showMessageBox(recorderWindow, { message: 'Пульт не отвечает. Откройте ярлык «IVAN100 - Запись уроков» и повторите попытку.', buttons: ['ОК'] }));
  })();
  try { await recorderOpening; } finally { recorderOpening = null; }
}

async function createSharingPicker(request, callback) {
  const window = new BrowserWindow({ title: 'Что показать участникам?', parent: mainWindow, modal: true, ...windowPlacement(900, 670), minWidth: 650, minHeight: 500, icon, autoHideMenuBar: true, webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false, preload: path.join(__dirname, 'sharing-preload.cjs'), partition: 'sharing-picker' } });
  window.setMenu(null);
  const entry = { window, request, sources: [], callback, finished: false };
  entry.finish = value => {
    if (entry.finished) return; entry.finished = true; pickers.delete(window.webContents.id);
    try { callback(value); } catch { /* Requesting page was closed while choosing. */ }
    if (!window.isDestroyed()) window.close();
  };
  pickers.set(window.webContents.id, entry);
  window.on('closed', () => entry.finish({}));
  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  window.webContents.on('will-navigate', event => event.preventDefault());
  await window.loadFile(PICKER_PAGE);
}
ipcMain.handle('sharing:list', async event => {
  const entry = pickerFor(event); if (!entry) throw new Error('Недоступно');
  entry.sources = await desktopCapturer.getSources({ types: ['screen', 'window'], thumbnailSize: { width: 320, height: 180 }, fetchWindowIcons: true });
  return { audioRequested: entry.request.audioRequested, sources: entry.sources.map(source => ({ id: source.id, name: source.name, thumbnail: source.thumbnail.toDataURL(), kind: source.id.startsWith('screen:') ? 'screen' : 'window' })) };
});
ipcMain.handle('sharing:choose', (event, sourceId, withAudio) => {
  const entry = pickerFor(event); if (!entry) throw new Error('Недоступно');
  const result = policy.sharingResult({ sources: entry.sources, sourceId, withAudio: withAudio === true, request: entry.request });
  entry.finish(result);
});
ipcMain.handle('sharing:cancel', event => { pickerFor(event)?.finish({}); });
ipcMain.handle('detached:state',event=>{const host=detachedForEvent(event);if(!host)throw Error('Недоступно');return host.state();});
ipcMain.handle('detached:action',async(event,action)=>{const host=detachedForEvent(event);if(!host)throw Error('Недоступно');if(action==='return'){await host.returnToTabs();if(mainWindow.isMinimized())mainWindow.restore();mainWindow.show();mainWindow.focus();return;}if(action==='reload')return host.reload();throw Error('Недоступно');});
ipcMain.handle('shell:state', event => { if (!validShell(event)) throw new Error('Недоступно'); return state; });
ipcMain.handle('shell:action', async (event, action, value) => {
  if (!validShell(event)) throw new Error('Недоступно');
  if (action === 'cabinet') { platformView.webContents.focus(); return; }
  if (action === 'recorder' || action === 'archive') {
    try { return await openRecorder(action === 'archive' ? '/archive' : '/'); }
    catch { await dialog.showMessageBox(mainWindow, { title: 'Пульт записи', message: 'Не удалось открыть пульт. Проверьте, что помощник запущен, и повторите.', buttons: ['ОК'] }); return; }
  }
  if (action === 'recording-settings') return openLink('https://ivan100.ru/?desktop=teacher&view=recording');
  if (action === 'retry') return platformTabs.reload();
  if (typeof action === 'string' && action.startsWith('tab-')) return tabAction(action, value);
  if (action === 'downloads' || action === 'accounts') return toggleUtilityPanel(action);
  if (action === 'tools-menu') return openToolsMenu(value);
  if (action === 'help-open') { closePanel(); platformTabs.setOverlay(true); return; }
  if (action === 'help-close') { platformTabs.setOverlay(false); return; }
  if (action === 'check-updates') return updates?.check();
  if (action === 'apply-update') return updates?.apply();
});
ipcMain.on('teacher:app-info', event => {
  event.returnValue = validPlatformEvent(event) ? { version: app.getVersion(), autoUpdates: true, platformTabs: true, studentBrowserWindow: true, teacherTheoryWindow:true, teacherTheoryProtected:teacherTheoryWindows.protectedContents(event.sender) } : {};
});
ipcMain.handle('teacher:theory-window',async(event,url)=>{
  if(!validPlatformEvent(event))throw new Error('Недоступно');
  return teacherTheoryWindows.open(url);
});
ipcMain.handle('teacher:student-window', async (event, url) => {
  if (!validPlatformEvent(event)) throw new Error('Недоступно');
  return openStudentWindow(url, { app, shell });
});
ipcMain.handle('teacher:tab-title', (event, title) => {
  if (!validPlatformEvent(event) || typeof title !== 'string' || title.length > 200) throw new Error('Недоступно');
  platformTabs.setTitle(event.sender, title);
});
ipcMain.handle('teacher:remember', (event, code, label, account) => {
  if (!validPlatformEvent(event)) throw new Error('Недоступно');
  credentials.remember(code, label, account); pushPanel(); return true;
});
ipcMain.handle('teacher:chooser', async event => { if (!validPlatformEvent(event)) throw new Error('Недоступно'); await recordingPrivacy.set('accounts', true); showPanel('accounts'); });
ipcMain.handle('teacher:download', async (event, url, name, token) => {
  if (!validPlatformEvent(event) || !policy.isUploadedFile(url)) throw new Error('Недоступно');
  try { await nativeDownloads.file(event.sender, url, typeof name === 'string' ? name : '', token); }
  catch (error) {
    await dialog.showMessageBox(mainWindow, { title: 'Загрузки', message: error.message?.startsWith('Войдите') || error.message?.startsWith('Файл недоступен') ? error.message : 'Не удалось скачать файл. Проверьте интернет и повторите.', buttons: ['ОК'] });
    throw new Error('Не удалось скачать файл.');
  }
});
ipcMain.handle('teacher:recording-privacy', async (event, reason, hidden) => {
  if (!validPlatformEvent(event) || !['platform', 'account', 'sessions'].includes(reason) || typeof hidden !== 'boolean') throw new Error('Недоступно');
  try {
    const tab = platformTabs?.forContents(event.sender);
    return tab ? await platformTabs.setPrivacy(event.sender, reason, hidden) : await recordingPrivacy.set(reason, hidden);
  }
  catch { throw new Error('Не удалось скрыть раздел в записи. Проверьте подключение пульта к OBS и повторите.'); }
});
ipcMain.handle('panel:state', event => { if (!validPanel(event)) throw new Error('Недоступно'); return panelState(); });
ipcMain.handle('panel:action', async (event, action, id) => {
  if (!validPanel(event)) throw new Error('Недоступно');
  if (action === 'close') return closePanel();
  if (action === 'folder') return shell.openPath(app.getPath('downloads'));
  if (action === 'clear') return downloads.clear();
  if (action === 'open') { const error = await shell.openPath(downloads.existing(id)); if (error) throw new Error('Windows не смогла открыть файл.'); return; }
  if (action === 'show') return shell.showItemInFolder(downloads.existing(id));
  if (action === 'remove') { credentials.remove(id); pushPanel(); return; }
  if (action === 'choose') {
    if (!policy.isPlatform(platformView.webContents.getURL())) throw new Error('Откройте страницу входа в кабинет.');
    const available = await platformView.webContents.executeJavaScript("Boolean(document.querySelector('input[data-teacher-desktop-code]'))");
    if (!available) throw new Error('Сначала выйдите из текущего аккаунта на платформе.');
    platformView.webContents.send('teacher:fill', credentials.code(id)); closePanel(); platformView.webContents.focus();
  }
});
ipcMain.on('panel:drag', (event, id) => {
  if (!validPanel(event)) return;
  try { event.sender.startDrag({ file: downloads.existing(id), icon }); } catch { pushPanel(); }
});

async function start() {
  if (!app.isPackaged && process.argv.includes('--secondary-display')) {
    workDisplay = screen.getAllDisplays().find(display => display.id !== screen.getPrimaryDisplay().id);
    console.log(workDisplay ? '[QA] App opens on the secondary display.' : '[QA] Only one display is available.');
  }
  try { settings = JSON.parse(fs.readFileSync(settingsFile(), 'utf8')); } catch { settings = {}; }
  if (!settings || typeof settings !== 'object' || Array.isArray(settings)) settings = {};
  credentials = new TeacherCredentials(path.join(app.getPath('userData'), 'teacher-credentials.json'), safeStorage);
  downloads = new Downloads(app.getPath('downloads'), path.join(app.getPath('userData'), 'downloads.json'), first => {
    const active = downloads.list().filter(e => e.state === 'progressing');
    const bytes = active.reduce((sum, e) => sum + e.bytes, 0), total = active.reduce((sum, e) => sum + e.total, 0);
    mainWindow?.setProgressBar(active.length ? total ? bytes / total : 2 : -1);
    updateState({ download: active.length ? `${Math.round(total ? bytes / total * 100 : 0)}%` : '', downloadCount: downloads.list().length });
    if (first) showPanel('downloads'); else pushPanel();
  });
  platformSession = session.fromPartition('persist:teacher'); configurePlatformSession(platformSession);
  for (const name of ['shell', 'sharing-picker', 'utilities']) {
    const localSession = session.fromPartition(name);
    localSession.setPermissionCheckHandler(() => false);
    localSession.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
  }
  const bounds = settings.bounds || {};
  mainWindow = new BrowserWindow({ title: TITLE, ...windowPlacement(Math.max(960, Math.min(bounds.width || 1440, 2400)), Math.max(640, Math.min(bounds.height || 960, 1600))), minWidth: 800, minHeight: 600, icon, backgroundColor: '#f7f7fd', autoHideMenuBar: true, webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false, preload: path.join(__dirname, 'preload.cjs'), partition: 'shell' } });
  mainWindow.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  mainWindow.webContents.on('will-navigate', event => event.preventDefault());
  mainWindow.on('resize', updateBounds); mainWindow.on('move', updateBounds); mainWindow.on('enter-full-screen', updateBounds); mainWindow.on('leave-full-screen', updateBounds);
  mainWindow.on('minimize', () => utilityWindow?.hide());
  mainWindow.on('restore', () => { updateBounds(); if (panelOpen) utilityWindow?.showInactive(); });
  mainWindow.on('close', () => { if (!mainWindow.isMaximized()) settings.bounds = mainWindow.getBounds(); settings.maximized = mainWindow.isMaximized(); saveSettings(); });
  mainWindow.on('closed', () => { platformTabs?.destroy(); utilityWindow?.destroy(); mainWindow = null; app.quit(); });
  mainWindow.on('query-session-end', () => updates?.onSessionEnd());
  mainWindow.on('session-end', () => updates?.onSessionEnd());
  platformTabs = new PlatformTabs({
    createView: createPlatformView,
    attach: view => mainWindow.contentView.addChildView(view),
    detach: view => mainWindow?.contentView.removeChildView(view),
    onState: changes => updateState(changes),
    onActive: view => {
      if (htmlFullscreenView && htmlFullscreenView !== view) {
        const previous = htmlFullscreenView; htmlFullscreenView = null;
        void previous.webContents.executeJavaScript('document.exitFullscreen?.()').catch(() => {});
        mainWindow.setFullScreen(false);
      }
      platformView = view; updateBounds();
    },
    privacy: (reason, hidden) => recordingPrivacy.set(reason, hidden),
    afterPaint: async contents => {
      if (contents.isDestroyed()) return;
      await Promise.race([
        contents.executeJavaScript('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))'),
        new Promise((_, reject) => setTimeout(() => reject(new Error('Platform paint timed out')), 2500))
      ]);
    }
  });
  // A native child window makes downloaded files ordinary OS drags into the cabinet
  // and other programs, without crossing Chromium's same-window frame boundary.
  utilityWindow = new BrowserWindow({ title: 'IVAN100 — Загрузки и входы', parent: mainWindow, show: false, frame: false, transparent: true, backgroundColor: '#00000000', hasShadow: false, skipTaskbar: true, resizable: false, minimizable: false, maximizable: false, fullscreenable: false, webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false, partition: 'utilities', preload: path.join(__dirname, 'panel-preload.cjs') } });
  utilityWindow.setMenu(null);
  utilityWindow.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  utilityWindow.webContents.on('will-navigate', event => event.preventDefault());
  utilityWindow.on('close', event => { event.preventDefault(); closePanel(); });
  utilityWindow.on('closed', () => { utilityWindow = null; });
  updateBounds(); await utilityWindow.loadFile(PANEL_PAGE);
  updateState({ downloadCount: downloads.list().length });
  Menu.setApplicationMenu(Menu.buildFromTemplate([
    { label: 'Приложение', submenu: [
      { label: 'Открыть кабинет', accelerator: 'Ctrl+1', click: () => platformView.webContents.focus() },
      { label: 'Пульт записи', accelerator: 'Ctrl+2', click: () => void openRecorder('/') },
      { label: 'Архив и теория', accelerator: 'Ctrl+3', click: () => void openRecorder('/archive') },
      { label: 'Загрузки', accelerator: 'Ctrl+J', click: () => showPanel('downloads') },
      { label: 'Сохранённые входы', click: () => showPanel('accounts') },
      { label: 'Установка пульта', click: () => void openLink('https://ivan100.ru/?desktop=teacher&view=recording') },
      { label: 'Обновления приложения', click: () => mainWindow.webContents.send('shell:show-updates') },
      { type: 'separator' },
      { label: 'Открыть текущую страницу в браузере', click: () => { const url = platformView.webContents.getURL(); if (policy.isPlatform(url)) void shell.openExternal(url); } },
      { label: 'Сбросить разрешения камеры и микрофона', click: () => { delete settings.audio; delete settings.video; saveSettings(); void dialog.showMessageBox(mainWindow, { message: 'Разрешения сброшены', detail: 'Уже начатый звонок продолжит работать. При следующем запросе приложение снова спросит разрешение.', buttons: ['ОК'] }); } },
      { type: 'separator' }, { role: 'quit', label: 'Выйти из приложения' }
    ] },
    { label: 'Правка', submenu: [{ role: 'undo', label: 'Отменить' }, { role: 'redo', label: 'Повторить' }, { type: 'separator' }, { role: 'cut', label: 'Вырезать' }, { role: 'copy', label: 'Копировать' }, { role: 'paste', label: 'Вставить' }, { role: 'selectAll', label: 'Выделить всё' }] },
    { label: 'Вид', submenu: [{ label: 'Обновить текущую вкладку', accelerator: 'Ctrl+R', click: () => void tabAction('tab-reload') },
      { label: 'Обновить вкладку', accelerator: 'F5', visible: false, click: () => void tabAction('tab-reload') },
      { label: 'Новая вкладка', accelerator: 'Ctrl+T', click: () => void tabAction('tab-new') },
      { label: 'Закрыть вкладку', accelerator: 'Ctrl+W', click: () => void tabAction('tab-close') },
      { label: 'Следующая вкладка', accelerator: 'Ctrl+Tab', click: () => void tabAction('tab-next') },
      { label: 'Предыдущая вкладка', accelerator: 'Ctrl+Shift+Tab', click: () => void tabAction('tab-previous') }, { role: 'resetZoom', label: 'Масштаб 100%' }, { role: 'zoomIn', label: 'Увеличить' }, { role: 'zoomOut', label: 'Уменьшить' }, { role: 'togglefullscreen', label: 'Полный экран' }, ...(!app.isPackaged ? [
      { label: 'Диагностика кабинета', accelerator: 'Ctrl+Shift+I', click: () => platformView.webContents.toggleDevTools() },
      { label: 'Проверить окно демонстрации', accelerator: 'Ctrl+Shift+D', click: () => void createSharingPicker({ frame: platformView.webContents.mainFrame, videoRequested: true, audioRequested: true }, () => {}).catch(() => {}) }
    ] : [])] },
    { label: 'Справка', submenu: [{ label: 'Как пользоваться приложением', click: () => mainWindow.webContents.send('shell:show-help') }, { label: 'О приложении', click: () => void dialog.showMessageBox(mainWindow, { title: TITLE, message: `${TITLE} · ${app.getVersion()}`, detail: 'Приложение преподавателя для Windows. Кабинет обновляется вместе с ivan100.ru. Пульт записи устанавливается отдельно и хранит видео на вашем компьютере.', buttons: ['ОК'] }) }] }
  ]));
  await mainWindow.loadFile(SHELL_PAGE);
  if (settings.maximized) mainWindow.maximize();
  await platformTabs.add(policy.PLATFORM_URL);
  void recorderIsOnline().then(ready => updateState({ recorderReady: ready }));
  updates = new TeacherAppUpdates({ updater: require('electron-updater').autoUpdater, app,
    report: update => updateState({ update }),
    isBusy: async () => await readRecorderBusy() || [...ownedWebContents].some(id => require('electron').webContents.fromId(id)?.isCurrentlyAudible())
  });
  updates.start();
}
