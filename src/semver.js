// Comparaison de numéros de version, versions bêta comprises (règles SemVer) :
// 1.2.9 < 1.3.0-beta.1 < 1.3.0-beta.2 < 1.3.0-beta.10 < 1.3.0
// Utilisé par l'application (src/main.js) et par les scripts de construction (scripts/).
function parse(v) {
  const s = String(v || '').trim().replace(/^v/i, '').split('+')[0];
  const i = s.indexOf('-');
  const core = (i < 0 ? s : s.slice(0, i)).split('.').map(n => parseInt(n, 10) || 0);
  while (core.length < 3) core.push(0);
  const pre = i < 0 ? [] : s.slice(i + 1).split('.').filter(Boolean);
  return { core, pre };
}
function cmpVer(a, b) {
  const x = parse(a), y = parse(b);
  for (let k = 0; k < Math.max(x.core.length, y.core.length); k++) {
    const d = (x.core[k] || 0) - (y.core[k] || 0);
    if (d) return d > 0 ? 1 : -1;
  }
  // À numéro égal, une version bêta passe avant la version définitive
  if (!x.pre.length || !y.pre.length) return x.pre.length === y.pre.length ? 0 : (x.pre.length ? -1 : 1);
  for (let k = 0; k < Math.max(x.pre.length, y.pre.length); k++) {
    const p = x.pre[k], q = y.pre[k];
    if (p === undefined) return -1;
    if (q === undefined) return 1;
    const np = /^\d+$/.test(p), nq = /^\d+$/.test(q);
    if (np && nq) { const d = Number(p) - Number(q); if (d) return d > 0 ? 1 : -1; continue; }
    if (np !== nq) return np ? -1 : 1;
    if (p !== q) return p < q ? -1 : 1;
  }
  return 0;
}
const isPre = (v) => parse(v).pre.length > 0;
const coreOf = (v) => parse(v).core.slice(0, 3).join('.');
// Numéro valide pour une version publiée : X.Y.Z ou X.Y.Z-beta.N (le « v » initial est accepté)
const TAG_RE = /^v?(\d+\.\d+\.\d+(?:-[0-9A-Za-z]+(?:\.[0-9A-Za-z]+)*)?)$/;

module.exports = { cmpVer, isPre, coreOf, TAG_RE };
