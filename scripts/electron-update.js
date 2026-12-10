// Mise à jour automatique du moteur Electron. Utilisé par .github/workflows/electron-update.yml.
// Écrit ses résultats dans $GITHUB_OUTPUT.
//
// node scripts/electron-update.js check
//   Travaille sur la DERNIÈRE VERSION STABLE publiée (dossier STABLE_DIR), jamais sur le code en cours
//   (bêta) de la branche main. Si un correctif d'Electron (même version majeure) est sorti après la
//   construction de cette version stable : numéro +0.0.1, package.json et journal des modifications
//   mis à jour dans STABLE_DIR ; l'entrée du journal est copiée dans ENTRY_FILE.
//   Variables : STABLE_DIR, STABLE_PUBLISHED (date de publication de la version stable), ENTRY_FILE.
//
// node scripts/electron-update.js sync-main
//   Reporte dans la branche main (dossier courant) l'entrée du journal (ENTRY_FILE) et la version
//   d'Electron (TARGET), pour que les versions suivantes en tiennent compte.
//
// node scripts/electron-update.js major
//   Passage à une nouvelle version MAJEURE d'Electron, uniquement dans main (dossier courant) :
//   aucune version publiée ; elle sera testée dans la prochaine version bêta.
const fs = require('fs');
const path = require('path');
const { execSync } = require('child_process');
const { cmpVer } = require('../src/semver');

const mode = process.argv[2] || 'check';
const out = (k, v) => {
  if (process.env.GITHUB_OUTPUT) fs.appendFileSync(process.env.GITHUB_OUTPUT, `${k}=${v}\n`);
  console.log(`${k}=${v}`);
};
const readJSON = (f) => JSON.parse(fs.readFileSync(f, 'utf8'));
const writeJSON = (f, o) => fs.writeFileSync(f, JSON.stringify(o, null, 2) + '\n');
const plain = (v) => /^\d+\.\d+\.\d+$/.test(v);
const major = (v) => Number(String(v).split('.')[0]);
const range = (pkg) => String((pkg.devDependencies || {}).electron || '0.0.0').replace(/^[\^~]/, '');

function electronVersions() {
  const all = JSON.parse(execSync('npm view electron versions --json', { encoding: 'utf8' })).filter(plain);
  let times = {};
  try { times = JSON.parse(execSync('npm view electron time --json', { encoding: 'utf8' })); } catch {}
  return { all, times };
}
function insertEntry(log, entry) {
  if (log.some(e => e.version === entry.version)) return log;
  const i = log.findIndex(e => cmpVer(e.version, entry.version) < 0);
  if (i < 0) log.push(entry); else log.splice(i, 0, entry);
  return log;
}

if (mode === 'check') {
  const root = path.resolve(process.env.STABLE_DIR || path.join(__dirname, '..'));
  const pkgFile = path.join(root, 'package.json');
  const logFile = path.join(root, 'src', 'changelog.json');
  const pkg = readJSON(pkgFile);
  const declared = range(pkg);
  const curMajor = major(declared);
  const { all, times } = electronVersions();
  const sameMajor = all.filter(v => major(v) === curMajor && cmpVer(v, declared) >= 0).sort(cmpVer);
  const newest = all.slice().sort(cmpVer).pop();
  out('declared', declared);
  out('newest', newest);
  out('major_available', major(newest) > curMajor ? String(major(newest)) : '');

  // Version d'Electron réellement livrée dans la version stable : la plus récente de la même version
  // majeure déjà publiée au moment de sa construction (npm install prend la plus récente compatible).
  const published = Date.parse(process.env.STABLE_PUBLISHED || '');
  let shipped = declared;
  if (Number.isFinite(published)) {
    const before = sameMajor.filter(v => Date.parse(times[v] || '') <= published);
    if (before.length) shipped = before[before.length - 1];
  }
  const target = sameMajor[sameMajor.length - 1];
  out('shipped', shipped);
  if (!target || cmpVer(target, shipped) <= 0) { out('updated', 'false'); process.exit(0); }

  // Prochain numéro : plus grand numéro normal (tags vX.Y.Z, package.json, journal) + 0.0.1.
  // Les versions bêta (vX.Y.Z-beta.N) ne sont pas prises en compte.
  let tags = [];
  try {
    tags = execSync('git tag --list "v*"', { encoding: 'utf8' }).split(/\r?\n/)
      .map(s => s.trim().replace(/^v/, '')).filter(plain);
  } catch {}
  const logged = readJSON(logFile).map(e => e.version).filter(plain);
  const base = [pkg.version, ...tags, ...logged].filter(plain).sort(cmpVer).pop();
  const [M, m, p] = base.split('.').map(Number);
  const next = `${M}.${m}.${p + 1}`;

  pkg.version = next;
  pkg.devDependencies.electron = '^' + target;
  writeJSON(pkgFile, pkg);
  const entry = {
    version: next,
    date: new Date().toISOString().slice(0, 10),
    fr: [`Mise à jour automatique du moteur Electron : ${shipped} → ${target} (correctifs de sécurité de Chromium et Node.js).`],
    en: [`Automatic Electron engine update: ${shipped} → ${target} (Chromium and Node.js security fixes).`]
  };
  writeJSON(logFile, insertEntry(readJSON(logFile), entry));
  if (process.env.ENTRY_FILE) writeJSON(process.env.ENTRY_FILE, entry);

  out('updated', 'true');
  out('target', target);
  out('version', next);
  out('tag', 'v' + next);
} else if (mode === 'sync-main') {
  const root = process.cwd();
  const pkgFile = path.join(root, 'package.json');
  const logFile = path.join(root, 'src', 'changelog.json');
  const entry = readJSON(process.env.ENTRY_FILE);
  writeJSON(logFile, insertEntry(readJSON(logFile), entry));
  const pkg = readJSON(pkgFile);
  const target = process.env.TARGET || '';
  // main ne recule jamais : seulement si la version cible est plus récente, dans la même version majeure
  if (plain(target) && major(target) === major(range(pkg)) && cmpVer(target, range(pkg)) > 0) {
    pkg.devDependencies.electron = '^' + target;
    writeJSON(pkgFile, pkg);
  }
  out('synced', 'true');
} else if (mode === 'major') {
  const root = process.cwd();
  const pkgFile = path.join(root, 'package.json');
  const pkg = readJSON(pkgFile);
  const { all } = electronVersions();
  const newest = all.slice().sort(cmpVer).pop();
  if (major(newest) <= major(range(pkg))) { out('major_set', ''); process.exit(0); }
  pkg.devDependencies.electron = '^' + newest;
  writeJSON(pkgFile, pkg);
  out('major_set', newest);
} else {
  console.error('Mode inconnu : ' + mode);
  process.exit(2);
}
