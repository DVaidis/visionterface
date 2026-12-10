// Visionterface — client de bureau non officiel pour visio.numerique.gouv.fr
// Licence MIT — D. C. Vaidis
const {
  app, BrowserWindow, session, ipcMain, shell, desktopCapturer,
  powerSaveBlocker, dialog, Menu, clipboard, net, systemPreferences
} = require('electron');
const IS_WIN = process.platform === 'win32';
const IS_MAC = process.platform === 'darwin';
const path = require('path');
const fs = require('fs');
const os = require('os');
const pkg = require('../package.json');
const { cmpVer, isPre, TAG_RE } = require('./semver');
// Dépôt GitHub pour la détection des nouvelles versions ("utilisateur/depot"), défini dans package.json
const UPDATE_REPO = ((pkg.visionterface && pkg.visionterface.githubRepo) || '').trim();

const HOME = 'https://visio.numerique.gouv.fr/';
const PARTITION = 'persist:visio';
// Domaines autorisés dans la fenêtre (Visio + authentification ProConnect / fournisseurs d'identité gouv.)
const ALLOWED_HOST = /(^|\.)((numerique\.)?gouv\.fr|proconnect\.gouv\.fr|agentconnect\.gouv\.fr)$/i;

let win = null;
let psbId = null;          // blocage de la mise en veille pendant une réunion
let quitting = false;

// ---------- Stockage local (liens nommés + réglages) ----------
const dataFile = () => path.join(app.getPath('userData'), 'visio-data.json');
function loadData() {
  try { return JSON.parse(fs.readFileSync(dataFile(), 'utf8')); }
  catch { return { links: [], settings: { keepSessionCookies: true, alwaysOnTop: false } }; }
}
function saveData(d) {
  fs.mkdirSync(path.dirname(dataFile()), { recursive: true });
  fs.writeFileSync(dataFile(), JSON.stringify(d, null, 2), 'utf8');
}
// Reprise des données de l'ancien nom (Visio Desktop) : liens + session
(function migrate() {
  try {
    const nu = app.getPath('userData');
    for (const old of ['Visio Desktop', 'visio-desktop']) {
      const od = path.join(app.getPath('appData'), old);
      if (od === nu || !fs.existsSync(path.join(od, 'visio-data.json'))) continue;
      if (fs.existsSync(path.join(nu, 'visio-data.json'))) break;
      fs.mkdirSync(nu, { recursive: true });
      fs.copyFileSync(path.join(od, 'visio-data.json'), path.join(nu, 'visio-data.json'));
      const op = path.join(od, 'Partitions');
      if (fs.existsSync(op)) fs.cpSync(op, path.join(nu, 'Partitions'), { recursive: true });
      break;
    }
  } catch (e) { console.error('migration', e); }
})();
let data = loadData();
data.settings = Object.assign({ keepSessionCookies: true, alwaysOnTop: false }, data.settings || {});
delete data.settings.autoMini;   // réglage de la 1.2.0 supprimé (passage automatique en fenêtre volante)

// ---------- Journal de diagnostic ----------
// Fichier visionterface.log dans le dossier de données (Aide > Versions > Ouvrir le journal).
// Sert à comprendre les blocages : fenêtre qui ne répond plus, page Visio qui plante, réseau…
const LOG_MAX = 512 * 1024;
const logFile = () => path.join(app.getPath('userData'), 'visionterface.log');
function log(msg) {
  try {
    const f = logFile();
    fs.mkdirSync(path.dirname(f), { recursive: true });
    try { if (fs.statSync(f).size > LOG_MAX) fs.renameSync(f, f + '.old'); } catch {}
    fs.appendFileSync(f, `${new Date().toISOString()} ${msg}\n`, 'utf8');
  } catch {}
}

// ---------- Une seule instance ----------
// Journal technique de Chromium limité aux erreurs fatales (évite les messages dans la console)
app.commandLine.appendSwitch('log-level', '3');

// ---------- Priorité et affichage en arrière-plan ----------
// Quand la fenêtre est couverte, réduite ou en arrière-plan, Chromium baisse la priorité de ses
// processus (« mode efficacité » de Windows 11) et peut cesser de dessiner la page (fenêtre blanche
// au retour). Pour une visioconférence, on garde la priorité normale et l'affichage actif.
// La priorité n'est jamais montée au-dessus de la normale (le reste du PC n'est pas pénalisé).
app.commandLine.appendSwitch('disable-renderer-backgrounding');
app.commandLine.appendSwitch('disable-background-timer-throttling');
app.commandLine.appendSwitch('disable-backgrounding-occluded-windows');
if (IS_WIN) app.commandLine.appendSwitch('disable-features', 'CalculateNativeWinOcclusion');
// Réglage de secours : sans accélération graphique (fenêtre blanche, noire ou invisible avec certaines cartes)
if (data.settings.disableGpu === true) app.disableHardwareAcceleration();

if (!app.requestSingleInstanceLock()) { app.quit(); }
app.on('second-instance', (_e, argv) => {
  if (!win) return;
  if (mini) setMini(false);   // relancer Visionterface remet toujours la fenêtre en grand
  bringToFront('second lancement');
  const url = argv.find(a => /^https?:\/\//i.test(a));
  if (url) win.webContents.send('open-url', url);
});

// ---------- Session persistante ----------
function setupSession() {
  const ses = session.fromPartition(PARTITION);

  // User-Agent sans le marqueur "Electron" (certains sites le refusent)
  ses.setUserAgent(ses.getUserAgent().replace(/\s?Electron\/\S+/, '').replace(/\s?visio-desktop\/\S+/i, ''));

  // Caméra, micro, notifications, plein écran : accordés pour les domaines autorisés
  const okPerms = new Set(['media', 'display-capture', 'notifications', 'fullscreen',
    'clipboard-sanitized-write', 'clipboard-read', 'speaker-selection', 'idle-detection']);
  ses.setPermissionRequestHandler(async (wc, perm, cb, details) => {
    let host = '';
    try { host = new URL(details.requestingUrl || wc.getURL()).hostname; } catch {}
    if (!(okPerms.has(perm) && ALLOWED_HOST.test(host))) return cb(false);
    // macOS : demander l'autorisation système caméra / micro (fenêtre de macOS au premier usage)
    if (IS_MAC && perm === 'media') {
      try {
        const types = details.mediaTypes || [];
        if (types.includes('video')) await systemPreferences.askForMediaAccess('camera');
        if (types.includes('audio')) await systemPreferences.askForMediaAccess('microphone');
      } catch {}
    }
    cb(true);
  });
  ses.setPermissionCheckHandler((_wc, perm, origin) => {
    let host = '';
    try { host = new URL(origin).hostname; } catch {}
    return okPerms.has(perm) && ALLOWED_HOST.test(host);
  });

  // Partage d'écran : sélecteur maison (écrans + fenêtres), son système sous Windows
  ses.setDisplayMediaRequestHandler(async (_req, callback) => {
    // macOS : le partage d'écran exige l'autorisation « Enregistrement de l'écran »
    if (IS_MAC && systemPreferences.getMediaAccessStatus('screen') === 'denied') {
      const en = data.settings.lang === 'en';
      const r = await guardedDialog({
        type: 'info',
        buttons: en ? ['Open settings', 'Cancel'] : ['Ouvrir les réglages', 'Annuler'], defaultId: 0, cancelId: 1,
        message: en ? 'Screen sharing is blocked by macOS.' : 'Le partage d\'écran est bloqué par macOS.',
        detail: en ? 'Allow Visionterface in System Settings > Privacy & Security > Screen Recording, then restart the app.'
                   : 'Autorisez Visionterface dans Réglages Système > Confidentialité et sécurité > Enregistrement de l\'écran, puis relancez l\'application.'
      });
      if (r.response === 0) shell.openExternal('x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture');
      return callback({});
    }
    try {
      const sources = await desktopCapturer.getSources({
        types: ['screen', 'window'], thumbnailSize: { width: 320, height: 180 }
      });
      const list = sources.map(s => ({ id: s.id, name: s.name, thumb: s.thumbnail.toDataURL() }));
      if (mini) setMini(false);
      win.webContents.send('pick-source', list);
      ipcMain.once('source-picked', (_e, id, withAudio) => {
        const src = sources.find(s => s.id === id);
        if (!src) return callback({});
        const res = { video: src };
        if (withAudio && process.platform === 'win32') res.audio = 'loopback';
        callback(res);
      });
    } catch (e) { callback({}); }
  });
  return ses;
}

// Les cookies « de session » (sans date d'expiration) sont effacés à la fermeture.
// Option : on les transforme en cookies persistants (30 j) pour rester connecté.
async function persistSessionCookies() {
  if (!data.settings.keepSessionCookies) return;
  const ses = session.fromPartition(PARTITION);
  const cookies = await ses.cookies.get({});
  const exp = Math.floor(Date.now() / 1000) + 30 * 24 * 3600;
  for (const c of cookies) {
    if (!c.session) continue;
    // Partition dédiée à Visio : on garde aussi les cookies du fournisseur d'identité (ex. université)
    const host = c.domain.replace(/^\./, '');
    const det = {
      url: (c.secure ? 'https://' : 'http://') + host + (c.path || '/'),
      name: c.name, value: c.value, path: c.path, secure: c.secure,
      httpOnly: c.httpOnly, expirationDate: exp
    };
    if (!c.hostOnly) det.domain = c.domain;
    if (c.sameSite && c.sameSite !== 'unspecified') det.sameSite = c.sameSite;
    try { await ses.cookies.set(det); } catch {}
  }
  try { await ses.cookies.flushStore(); } catch {}
}

// ---------- Versions et vérification automatique ----------
async function getJSON(url) {
  const r = await net.fetch(url, { headers: { 'User-Agent': 'Visionterface', 'Accept': 'application/json' } });
  if (!r.ok) throw new Error('HTTP ' + r.status);
  return r.json();
}
function localVersions() {
  return {
    app: app.getVersion(), electron: process.versions.electron, chrome: process.versions.chrome,
    node: process.versions.node, v8: process.versions.v8,
    os: `${os.type()} ${os.release()} (${process.arch})`, repo: UPDATE_REPO
  };
}
async function checkVersions() {
  const res = { checkedAt: Date.now(), electron: null, app: null };
  // Electron (et donc Chromium / Node / V8 intégrés) : seules les 3 dernières versions majeures sont maintenues
  try {
    const rel = await getJSON('https://releases.electronjs.org/releases.json');
    const stable = rel.filter(r => r && r.version && !String(r.version).includes('-'));
    const major = v => parseInt(String(v).split('.')[0], 10);
    const majors = [...new Set(stable.map(r => major(r.version)))].sort((a, b) => b - a);
    const supported = majors.slice(0, 3);
    const cur = process.versions.electron, curMajor = major(cur);
    const newestOf = m => stable.filter(r => major(r.version) === m).map(r => r.version).sort(cmpVer).pop();
    const latest = newestOf(majors[0]);
    const latestInMajor = newestOf(curMajor) || cur;
    const entry = stable.find(r => r.version === latest) || {};
    let status;
    if (!supported.includes(curMajor)) status = 'obsolete';
    else if (cmpVer(cur, latestInMajor) < 0) status = 'minor';
    else status = curMajor === majors[0] ? 'ok' : 'supported';
    res.electron = { status, latest, latestChrome: entry.chrome || '', latestNode: entry.node || '', supported };
  } catch (e) { res.electron = { status: 'unknown', error: String(e.message || e) }; }
  // Visionterface : dernière Release GitHub.
  // Canal normal : /releases/latest, qui ignore les versions bêta (« pre-release »).
  // Canal bêta (version bêta installée, ou réglage « Recevoir les versions bêta ») : la plus récente
  // de toutes les Releases, bêta comprises, dont le fichier pour ce système est déjà construit.
  if (!UPDATE_REPO) res.app = { status: 'norepo' };
  else {
    const beta = isPre(app.getVersion()) || data.settings.betaChannel === true;
    const platRe = IS_MAC ? /-Mac\.dmg$/i : /-Windows\.zip$/i;
    try {
      let j;
      if (beta) {
        const list = await getJSON(`https://api.github.com/repos/${UPDATE_REPO}/releases?per_page=30`);
        const ok = (Array.isArray(list) ? list : []).filter(r => r && !r.draft &&
          TAG_RE.test(String(r.tag_name || '')) && (r.assets || []).some(a => platRe.test(a.name)));
        ok.sort((a, b) => cmpVer(b.tag_name, a.tag_name));
        if (!ok.length) throw new Error('aucune Release');
        j = ok[0];
      } else {
        j = await getJSON(`https://api.github.com/repos/${UPDATE_REPO}/releases/latest`);
      }
      const tag = String(j.tag_name || '').replace(/^v/i, '');
      const pre = !!j.prerelease || isPre(tag);
      let status = cmpVer(app.getVersion(), tag) >= 0 ? 'ok' : 'update';
      if (pre && !beta) status = 'ok';   // sécurité : jamais de bêta proposée hors canal bêta
      const asset = (re) => {
        const a = (j.assets || []).find(x => re.test(x.name));
        return a ? { name: a.name, url: a.browser_download_url, size: a.size } : null;
      };
      res.app = {
        latest: tag, url: j.html_url, notes: String(j.body || ''), prerelease: pre,
        channel: beta ? 'beta' : 'stable', status,
        win: asset(/-Windows\.zip$/i), mac: asset(/-Mac\.dmg$/i),
        canSelfUpdate: canSelfUpdate()
      };
    } catch (e) { res.app = { status: 'unknown', error: String(e.message || e) }; }
  }
  log(`Vérification des versions : Visionterface ${(res.app && res.app.status) || '?'} ${(res.app && res.app.latest) || ''}`
    + ` (canal ${(res.app && res.app.channel) || '?'}), Electron ${(res.electron && res.electron.status) || '?'}`);
  data.settings.lastCheck = res; saveData(data);
  if (win && !win.isDestroyed()) win.webContents.send('versions:result', res);
  return res;
}
function scheduleChecks() {
  const run = () => { if (data.settings.autoCheck !== false) checkVersions().catch(() => {}); };
  setTimeout(run, 8000);                       // peu après le démarrage
  setInterval(run, 24 * 3600 * 1000);          // puis une fois par jour
}

// ---------- Mise à jour de Visionterface ----------
// Windows (version installée par Install.bat) : téléchargement du zip de la Release, puis un petit
// script PowerShell attend la fermeture de l'application, remplace ses fichiers et la relance.
// macOS (application non signée) : ouverture du .dmg dans le navigateur.
function canSelfUpdate() {
  return process.platform === 'win32' && app.isPackaged &&
    path.basename(process.execPath).toLowerCase() === 'visionterface.exe';
}
async function downloadTo(url, file, expectedSize, onProgress) {
  const { Readable } = require('stream');
  const r = await net.fetch(url, { headers: { 'User-Agent': 'Visionterface' } });
  if (!r.ok || !r.body) throw new Error('HTTP ' + r.status);
  const total = Number(r.headers.get('content-length')) || expectedSize || 0;
  let done = 0;
  await new Promise((resolve, reject) => {
    const out = fs.createWriteStream(file);
    const src = Readable.fromWeb(r.body);
    src.on('data', (c) => { done += c.length; if (total) onProgress(Math.round(done * 100 / total)); });
    src.on('error', reject); out.on('error', reject); out.on('finish', resolve);
    src.pipe(out);
  });
  if (expectedSize && fs.statSync(file).size !== expectedSize) throw new Error('taille incorrecte');
}
async function installUpdate() {
  const info = data.settings.lastCheck && data.settings.lastCheck.app;
  if (!info || info.status !== 'update') throw new Error('Aucune mise à jour disponible');
  if (!canSelfUpdate()) {
    const target = (IS_MAC ? info.mac : info.win) || { url: info.url };
    shell.openExternal(target.url);
    return { mode: 'download' };
  }
  if (!info.win) throw new Error('Fichier Windows absent de la Release');
  log(`Mise à jour : téléchargement de ${info.win.name}`);
  const dir = path.join(app.getPath('temp'), 'visionterface-update');
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });
  const zip = path.join(dir, info.win.name);
  await downloadTo(info.win.url, zip, info.win.size, (p) => {
    if (win && !win.isDestroyed()) win.webContents.send('update:progress', p);
  });
  const installDir = path.dirname(process.execPath);
  const extractDir = path.join(dir, 'x');
  const logFile = path.join(dir, 'update.log');
  const exe = path.join(installDir, 'Visionterface.exe');
  // Script .cmd (pas PowerShell : souvent bloqué sur les postes gérés). Journal : %TEMP%\visionterface-update\update.log
  const cmdFile = path.join(dir, 'apply-update.cmd');
  fs.writeFileSync(cmdFile, [
    '@echo off',
    'chcp 65001 >nul',
    `set "LOG=${logFile}"`,
    'echo [%date% %time%] Debut de la mise a jour > "%LOG%"',
    'set /a N=0',
    ':wait',
    'tasklist /FI "IMAGENAME eq Visionterface.exe" 2>nul | find /I "Visionterface.exe" >nul',
    'if errorlevel 1 goto closed',
    'set /a N+=1',
    'if %N% GEQ 60 goto closed',
    'timeout /t 1 /nobreak >nul',
    'goto wait',
    ':closed',
    'echo Application fermee apres %N% s >> "%LOG%"',
    `if exist "${extractDir}" rmdir /s /q "${extractDir}"`,
    `mkdir "${extractDir}"`,
    `tar -xf "${zip}" -C "${extractDir}" >> "%LOG%" 2>&1`,
    `if not exist "${path.join(extractDir, 'Visionterface', 'Visionterface.exe')}" powershell -NoProfile -ExecutionPolicy Bypass -Command "Expand-Archive -LiteralPath '${zip.replace(/'/g, "''")}' -DestinationPath '${extractDir.replace(/'/g, "''")}' -Force" >> "%LOG%" 2>&1`,
    `if not exist "${path.join(extractDir, 'Visionterface', 'Visionterface.exe')}" (echo ERREUR : archive non extraite >> "%LOG%" & goto restart)`,
    `robocopy "${path.join(extractDir, 'Visionterface')}" "${installDir}" /MIR /R:5 /W:2 /NJH /NJS /NDL /NFL /NP >> "%LOG%" 2>&1`,
    'echo robocopy code %errorlevel% >> "%LOG%"',
    ':restart',
    'echo Redemarrage >> "%LOG%"',
    `start "" "${exe}"`,
    ''
  ].join('\r\n'), 'utf8');
  await persistSessionCookies();
  log(`Mise à jour : installation de ${info.latest}, redémarrage (journal de l'installation : ${path.join(dir, 'update.log')})`);
  const { spawn } = require('child_process');
  // « start » relance le script dans un processus totalement indépendant de l'application
  spawn('cmd.exe', ['/d', '/c', `start "" /min cmd.exe /d /c "${cmdFile}"`],
    { detached: true, stdio: 'ignore', windowsHide: true, windowsVerbatimArguments: true }).unref();
  quitting = true;
  setTimeout(() => app.exit(0), 500);
  return { mode: 'restart' };
}
function readChangelog() {
  try { return JSON.parse(fs.readFileSync(path.join(__dirname, 'changelog.json'), 'utf8')); }
  catch { return []; }
}

// ---------- Fenêtre volante (mini-fenêtre toujours au premier plan) ----------
// 1.3 : uniquement à la demande (bouton ⧉). Le passage automatique de la 1.2.0, au changement
// d'application, laissait la fenêtre petite quand on revenait dessus : supprimé.
// Pour revenir en grand : bouton « Agrandir », double-clic sur la barre de titre (agrandir),
// ou relancer Visionterface (raccourci du bureau).
let mini = false, switching = false, normalBounds = null, wasMaximized = false, miniSaveTimer = null;
const MINI_W = 420, MINI_H = 280, MINI_MIN_W = 240, MINI_MIN_H = 160;
// ---------- Premier plan, écrans, rafraîchissement de l'affichage ----------
// Windows refuse souvent de passer une fenêtre au premier plan (« verrou de premier plan ») : elle
// clignote dans la barre des tâches mais reste cachée. Contournement : passage très bref en
// « toujours au premier plan », puis retour au réglage choisi.
function bringToFront(reason) {
  if (!win || win.isDestroyed()) return;
  if (win.isMinimized()) win.restore();
  if (!win.isVisible()) win.show();
  ensureOnScreen();
  if (IS_WIN) {
    win.setAlwaysOnTop(true);
    win.moveTop();
    win.focus();
    if (mini) win.setAlwaysOnTop(true, 'floating'); else win.setAlwaysOnTop(!!data.settings.alwaysOnTop);
  } else {
    win.moveTop();
    win.focus();
  }
  repaint();
  if (reason) log(`Fenêtre ramenée au premier plan (${reason})`);
}
// La barre de titre doit être visible sur un écran branché (sinon fenêtre « invisible »)
function titleBarVisible(b) {
  const { screen } = require('electron');
  return screen.getAllDisplays().some(d => {
    const a = d.workArea;
    const w = Math.min(b.x + b.width, a.x + a.width) - Math.max(b.x, a.x);
    const h = Math.min(b.y + 40, a.y + a.height) - Math.max(b.y, a.y);
    return w >= 120 && h >= 20;
  });
}
function ensureOnScreen() {
  if (!win || win.isDestroyed() || win.isMinimized() || win.isMaximized() || win.isFullScreen()) return false;
  const b = win.getBounds();
  if (titleBarVisible(b)) return false;
  const { screen } = require('electron');
  const a = screen.getPrimaryDisplay().workArea;
  const w = Math.min(b.width, a.width), h = Math.min(b.height, a.height);
  win.setBounds(mini
    ? { x: a.x + a.width - w - 16, y: a.y + a.height - h - 16, width: w, height: h }
    : { x: a.x + Math.round((a.width - w) / 2), y: a.y + Math.round((a.height - h) / 2), width: w, height: h });
  log(`Fenêtre hors écran (${b.x}, ${b.y}, ${b.width}×${b.height}) : replacée sur l'écran principal`);
  return true;
}
// Redessine l'interface et la page Visio (évite une fenêtre blanche ou figée au retour)
const guestContents = new Set();
function repaint() {
  try { if (win && !win.isDestroyed()) win.webContents.invalidate(); } catch {}
  for (const c of guestContents) { try { if (!c.isDestroyed()) c.invalidate(); } catch {} }
}
// Les messages sont rattachés à la fenêtre : si elle est réduite, Windows les cache avec elle
// (l'application paraît alors bloquée). On restaure donc la fenêtre avant d'afficher un message.
function guardedDialog(opts, { steal = true } = {}) {
  if (!win || win.isDestroyed()) return dialog.showMessageBox(opts);
  if (steal) bringToFront();
  else {
    if (win.isMinimized()) win.restore();
    ensureOnScreen();
    if (!win.isFocused()) win.flashFrame(true);
  }
  return dialog.showMessageBox(win, opts);
}
function miniBounds() {
  const { screen } = require('electron');
  const wa = screen.getDisplayMatching(normalBounds || win.getBounds()).workArea;
  const s = data.settings.miniBounds;
  const okNum = (n) => Number.isFinite(n);
  let w = MINI_W, h = MINI_H;
  if (s && [s.x, s.y, s.width, s.height].every(okNum)) {
    const da = screen.getDisplayMatching(s).workArea;
    // Taille mémorisée, mais jamais plus de 60 % de l'écran (sinon ce n'est plus une petite fenêtre)
    w = Math.max(MINI_MIN_W, Math.min(Math.round(s.width), Math.round(da.width * 0.6)));
    h = Math.max(MINI_MIN_H, Math.min(Math.round(s.height), Math.round(da.height * 0.6)));
    if (s.x >= da.x && s.y >= da.y && s.x + w <= da.x + da.width && s.y + h <= da.y + da.height) {
      return { x: Math.round(s.x), y: Math.round(s.y), width: w, height: h };
    }
  }
  w = Math.min(w, Math.round(wa.width * 0.6)); h = Math.min(h, Math.round(wa.height * 0.6));
  return { x: wa.x + wa.width - w - 16, y: wa.y + wa.height - h - 16, width: w, height: h };
}
function setMini(on, opts = {}) {
  on = !!on;
  if (!win || win.isDestroyed() || on === mini) return mini;
  clearTimeout(miniSaveTimer);
  switching = true;
  try {
    if (on) {
      if (win.isMinimized()) win.restore();
      wasMaximized = win.isMaximized();
      normalBounds = win.getNormalBounds ? win.getNormalBounds() : win.getBounds();
      if (wasMaximized) win.unmaximize();
      const b = miniBounds();
      win.setMinimumSize(MINI_MIN_W, MINI_MIN_H);
      win.setBounds(b);
      win.setAlwaysOnTop(true, 'floating');
      if (IS_MAC) win.setVisibleOnAllWorkspaces(true);
    } else {
      if (IS_MAC) win.setVisibleOnAllWorkspaces(false);
      win.setAlwaysOnTop(!!data.settings.alwaysOnTop);
      if (!opts.keepMaximized && normalBounds) win.setBounds(normalBounds);
      win.setMinimumSize(720, 480);
      if (!opts.keepMaximized && wasMaximized) win.maximize();
    }
    mini = on;
  } finally { switching = false; }
  if (!on) bringToFront();   // replace aussi la fenêtre si sa position d'origine est hors écran
  log(on ? 'Fenêtre volante : activée' : 'Fenêtre volante : désactivée');
  win.webContents.send('mini:changed', mini);
  return mini;
}
function rememberMiniBounds() {
  if (!mini || switching || !win || win.isDestroyed()) return;
  clearTimeout(miniSaveTimer);
  miniSaveTimer = setTimeout(() => {
    if (!mini || switching || !win || win.isDestroyed() || win.isMaximized() || win.isMinimized()) return;
    data.settings.miniBounds = win.getBounds(); saveData(data);
  }, 600);
}

// ---------- Blocages : surveillance et reprise ----------
// Si l'interface ou la page Visio ne répond plus pendant HANG_MS, on propose de recharger.
const HANG_MS = Number(process.env.VT_HANG_MS) || 10000;
function watchHang(contents, label, isMain) {
  let hung = false, timer = null, asking = false;
  const ask = async () => {
    timer = null;
    if (!hung || asking || quitting || contents.isDestroyed()) return;
    asking = true;
    const en = data.settings.lang === 'en';
    let r = { response: 0 };
    try {
      r = await guardedDialog({
        type: 'warning', defaultId: 0, cancelId: 0,
        buttons: en ? ['Wait', 'Reload'] : ['Attendre', 'Recharger'],
        title: 'Visionterface',
        message: isMain
          ? (en ? 'Visionterface is not responding.' : 'Visionterface ne répond plus.')
          : (en ? 'The Visio page is not responding.' : 'La page Visio ne répond plus.'),
        detail: en ? 'Reload: you will have to rejoin the meeting. Details are written to the log (Versions > Open log).'
                   : 'Recharger : il faudra rejoindre la réunion. Les détails sont notés dans le journal (Versions > Ouvrir le journal).'
      }, { steal: false });
    } catch {}
    asking = false;
    log(`${label} : choix « ${r.response === 1 ? 'Recharger' : 'Attendre'} »`);
    if (r.response === 1) { try { contents.forcefullyCrashRenderer(); } catch (e) { log(`${label} : ${e}`); } }
    else if (hung) timer = setTimeout(ask, HANG_MS * 3);   // toujours bloqué : on redemande plus tard
  };
  contents.on('unresponsive', () => {
    if (hung) return;
    hung = true; log(`${label} : ne répond plus`);
    clearTimeout(timer); timer = setTimeout(ask, HANG_MS);
  });
  contents.on('responsive', () => {
    if (!hung) return;
    hung = false; clearTimeout(timer); timer = null; log(`${label} : répond de nouveau`);
  });
}
// Rechargement automatique après un plantage, limité à 3 par période de 2 minutes (évite les boucles)
function autoReload(contents, label) {
  let times = [];
  contents.on('render-process-gone', (_e, d) => {
    log(`${label} : processus arrêté (${d && d.reason}, code ${d && d.exitCode})`);
    if (quitting || (d && d.reason === 'clean-exit')) return;
    const now = Date.now();
    times = times.filter(x => now - x < 120000);
    if (times.length >= 3) { log(`${label} : trop de plantages, pas de rechargement automatique`); return; }
    times.push(now);
    setTimeout(() => { try { if (!contents.isDestroyed()) contents.reload(); } catch {} }, 1500);
  });
}

// ---------- Fenêtre ----------
function createWindow() {
  win = new BrowserWindow({
    width: 1280, height: 820, minWidth: 720, minHeight: 480,
    title: 'Visionterface',
    icon: path.join(__dirname, 'icon.png'),
    backgroundColor: '#f5f5fe',
    alwaysOnTop: !!data.settings.alwaysOnTop,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      webviewTag: true,
      backgroundThrottling: false   // pas de ralentissement quand la fenêtre est en arrière-plan
    }
  });
  // Windows : pas de menu. macOS : menu minimal indispensable (Cmd+C / Cmd+V / Cmd+Q…)
  Menu.setApplicationMenu(IS_MAC
    ? Menu.buildFromTemplate([{ role: 'appMenu' }, { role: 'editMenu' }, { role: 'windowMenu' }])
    : null);
  win.loadFile(path.join(__dirname, 'index.html'));
  // La fenêtre principale ne quitte jamais l'interface locale : liens externes → navigateur
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https:\/\//i.test(url)) shell.openExternal(url);
    return { action: 'deny' };
  });
  win.webContents.on('will-navigate', (e, url) => {
    if (!url.startsWith('file:')) { e.preventDefault(); if (/^https:\/\//i.test(url)) shell.openExternal(url); }
  });

  win.on('moved', rememberMiniBounds);
  win.on('resized', rememberMiniBounds);
  // Fenêtre volante agrandie (double-clic sur la barre de titre, Windows+Haut…) : retour à l'affichage normal
  win.on('maximize', () => { if (mini && !switching) setMini(false, { keepMaximized: true }); });
  watchHang(win.webContents, 'Interface', true);
  autoReload(win.webContents, 'Interface');
  // Journal + rafraîchissement : réduction, restauration, retour sur la fenêtre
  let lastFocusRepaint = 0;
  win.on('minimize', () => log('Fenêtre : réduite'));
  win.on('hide', () => log('Fenêtre : masquée'));
  win.on('restore', () => { log('Fenêtre : restaurée'); ensureOnScreen(); repaint(); });
  win.on('show', () => repaint());
  win.on('focus', () => {
    win.flashFrame(false);
    const now = Date.now();
    if (now - lastFocusRepaint > 2000) { lastFocusRepaint = now; repaint(); }
  });
  // Au démarrage : fenêtre visible, sur un écran branché, au premier plan
  win.webContents.once('did-finish-load', () => bringToFront('démarrage'));

  win.on('close', async (e) => {
    if (quitting) return;
    e.preventDefault();
    if (psbId !== null) {
      const r = await guardedDialog({
        type: 'question', defaultId: 1, cancelId: 1,
        ...(data.settings.lang === 'en'
          ? { buttons: ['Quit', 'Cancel'], title: 'Meeting in progress', message: 'A meeting seems to be in progress. Quit anyway?' }
          : { buttons: ['Quitter', 'Annuler'], title: 'Réunion en cours', message: 'Une réunion semble en cours. Quitter quand même ?' })
      });
      if (r.response !== 0) return;
    }
    quitting = true;
    await persistSessionCookies();
    app.quit();
  });
}

// Sécurise la <webview> : pas de Node, pas de preload étranger
app.on('web-contents-created', (_e, contents) => {
  contents.on('will-attach-webview', (_ev, webPreferences, params) => {
    delete webPreferences.preload;
    webPreferences.nodeIntegration = false;
    webPreferences.contextIsolation = true;
    webPreferences.backgroundThrottling = false;
    params.partition = PARTITION;
  });
  if (contents.getType() === 'webview') {
    guestContents.add(contents);
    contents.once('destroyed', () => guestContents.delete(contents));
    contents.setWindowOpenHandler(({ url }) => {
      let host = '';
      try { host = new URL(url).hostname; } catch {}
      if (ALLOWED_HOST.test(host)) contents.loadURL(url);
      else shell.openExternal(url);
      return { action: 'deny' };
    });
    // Rechargement automatique si la page plante ; proposition de rechargement si elle se fige
    autoReload(contents, 'Page Visio');
    watchHang(contents, 'Page Visio', false);
    contents.on('did-fail-load', (_ev, code, desc, url, isMain) => {
      // Nom du site seulement : jamais le code de la réunion dans le journal
      let host = ''; try { host = new URL(url).hostname; } catch {}
      if (isMain && code !== -3) log(`Page Visio : échec de chargement ${code} ${desc} (${host})`);
    });
  }
});

// ---------- IPC ----------
ipcMain.handle('data:get', () => data);
ipcMain.handle('versions:local', () => localVersions());
ipcMain.handle('versions:check', () => checkVersions());
ipcMain.handle('update:install', () => installUpdate());
ipcMain.handle('changelog:get', () => readChangelog());
ipcMain.handle('links:save', (_e, links) => { data.links = links; saveData(data); return true; });
ipcMain.handle('settings:set', (_e, s) => {
  data.settings = Object.assign(data.settings, s); saveData(data);
  if (win && 'alwaysOnTop' in s) win.setAlwaysOnTop(!!s.alwaysOnTop);
  return data.settings;
});
ipcMain.handle('meeting:active', (_e, active) => {
  if (active && psbId === null) { psbId = powerSaveBlocker.start('prevent-display-sleep'); log('Réunion : début'); }
  if (!active && psbId !== null) { powerSaveBlocker.stop(psbId); psbId = null; log('Réunion : fin'); }
  if (!active && mini) setMini(false);
  return active;
});
ipcMain.handle('mini:set', (_e, on) => setMini(!!on));
ipcMain.handle('log:open', async () => {
  log('Ouverture du journal');
  const err = await shell.openPath(logFile());
  if (err) shell.showItemInFolder(logFile());
  return logFile();
});
ipcMain.on('log:write', (_e, msg) => log('UI : ' + String(msg).slice(0, 300)));
ipcMain.handle('session:logout', async () => {
  const ses = session.fromPartition(PARTITION);
  await ses.clearStorageData();
  return true;
});
ipcMain.handle('clipboard:read', () => clipboard.readText());
ipcMain.handle('open-external', (_e, url) => {
  if (/^https:\/\//i.test(url)) shell.openExternal(url);
});

// Test de démarrage automatique (GitHub Actions) : l'interface doit se charger, puis on quitte.
const SMOKE = process.argv.includes('--smoke-test');
if (SMOKE) {
  setTimeout(() => { console.error('SMOKE TEST: délai dépassé'); app.exit(1); }, 45000);
  app.on('browser-window-created', (_e, w) => {
    w.webContents.once('did-finish-load', () => {
      w.webContents.executeJavaScript("!!document.getElementById('btnVersions') && typeof t === 'function'")
        .then(ok => { console.log('SMOKE TEST: ' + (ok ? 'OK' : 'ECHEC')); app.exit(ok ? 0 : 1); })
        .catch(e => { console.error('SMOKE TEST: ' + e); app.exit(1); });
    });
  });
}

app.on('child-process-gone', (_e, d) => {
  log(`Processus ${d && d.type} arrêté (${d && d.reason}, code ${d && d.exitCode})`);
});
app.on('before-quit', () => log('Fermeture'));

app.whenReady().then(() => {
  log(`Démarrage Visionterface ${app.getVersion()} — Electron ${process.versions.electron}, ${os.type()} ${os.release()} (${process.arch})`);
  const { screen, powerMonitor } = require('electron');
  try {
    const ds = screen.getAllDisplays().map(d => `${d.workArea.width}×${d.workArea.height}@${d.scaleFactor || 1}`);
    let gpu = '';
    try { const g = app.getGPUFeatureStatus(); gpu = `, affichage ${g.gpu_compositing || '?'}`; } catch {}
    log(`Écrans : ${ds.length} (${ds.join(', ')})${gpu}${data.settings.disableGpu === true ? ', accélération graphique désactivée' : ''}`);
  } catch {}
  setupSession();
  createWindow();
  // Écran débranché ou changé : la fenêtre revient sur un écran visible
  const recheck = (what) => () => { log('Écrans : ' + what); setTimeout(() => { if (ensureOnScreen()) repaint(); }, 500); };
  screen.on('display-removed', recheck('écran débranché'));
  screen.on('display-added', recheck('écran branché'));
  screen.on('display-metrics-changed', () => setTimeout(() => ensureOnScreen(), 500));
  // Veille / verrouillage : journal + affichage redessiné au retour
  powerMonitor.on('suspend', () => log('Veille'));
  powerMonitor.on('resume', () => { log('Sortie de veille'); setTimeout(repaint, 1000); });
  powerMonitor.on('lock-screen', () => log('Session verrouillée'));
  powerMonitor.on('unlock-screen', () => { log('Session déverrouillée'); setTimeout(repaint, 500); });
  if (!SMOKE) scheduleChecks();
  // Lien passé en argument (ex. raccourci) : ouvert au démarrage
  const url = process.argv.find(a => /^https?:\/\//i.test(a));
  if (url) win.webContents.once('did-finish-load', () => win.webContents.send('open-url', url));
});
app.on('window-all-closed', () => app.quit());
