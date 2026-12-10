// Préparation automatique sur GitHub Actions :
// - numéro de version de l'application = tag de la Release (ex. v1.3.0 -> 1.3.0 ; v1.3.0-beta.1 -> 1.3.0-beta.1)
// - dépôt GitHub utilisé pour la détection des nouvelles versions = ce dépôt
// - Mac : pour une version bêta, numéro « court » sans suffixe (macOS attend X.Y.Z)
const fs = require('fs');
const path = require('path');
const { TAG_RE, isPre, coreOf } = require('../src/semver');
const file = path.join(__dirname, '..', 'package.json');
const pkg = JSON.parse(fs.readFileSync(file, 'utf8'));
const repo = process.env.GITHUB_REPOSITORY || '';
const tag = (process.env.RELEASE_TAG || process.env.GITHUB_REF_NAME || '').trim();
const m = tag.match(TAG_RE) || tag.match(/^v?(\d+\.\d+)$/);
if (m) pkg.version = m[1].split(/[.-]/).length === 2 ? m[1] + '.0' : m[1];
else if (tag) console.log(`Tag « ${tag} » non reconnu : version inchangée (${pkg.version})`);
if (isPre(pkg.version)) {
  pkg.build = pkg.build || {};
  pkg.build.mac = Object.assign({}, pkg.build.mac, {
    bundleShortVersion: coreOf(pkg.version), bundleVersion: coreOf(pkg.version)
  });
}
if (repo) {
  pkg.visionterface = Object.assign({}, pkg.visionterface, { githubRepo: repo });
  pkg.repository = { type: 'git', url: `https://github.com/${repo}.git` };
}
fs.writeFileSync(file, JSON.stringify(pkg, null, 2) + '\n');
console.log(`version=${pkg.version}${isPre(pkg.version) ? ' (bêta)' : ''} repo=${repo || '(aucun)'}`);
