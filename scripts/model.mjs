// La Sonde — modèle d'agrégation.
// Entrées : data/sources/*.csv (MieuxVoter, nsppolls 2022), data/agent_polls.json, data/*.json
// Sortie  : site/data/site.json (tout ce dont le site a besoin)
import fs from 'node:fs';
import path from 'node:path';
import { readJSON, writeJSON, parseCSV, toDay, fromDay, round1, randn, normCdf, seed } from './lib.mjs';
import { momentum, crossings, openness, decode, updateHistory } from './v2.mjs';
import { signals } from './signals.mjs';
seed(2027); // tirages reproductibles d'une exécution à l'autre

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const P = (...a) => path.join(ROOT, ...a);
const cfg = readJSON(P('config.json'));
const M = cfg.model;
const CANDS = readJSON(P('data/candidates.json'));
const color = id => (CANDS[id] || CANDS._default).color;
const MVC = (() => { try { return Object.fromEntries(parseCSV(fs.readFileSync(P('data/sources/mieuxvoter_candidats.csv'), 'utf8')).map(r => [r.candidate_id, r])); } catch { return {}; } })();

const R1 = toDay(cfg.election.round1), R2 = toDay(cfg.election.round2);
// Fichier candidats MieuxVoter + corrections locales (retraits / déclarations plus récents).
const OVR = fs.existsSync(P('data/overrides.json')) ? readJSON(P('data/overrides.json')) : { withdrawals: [], declarations: [], required: [] };
function roster() {
  const rows = parseCSV(fs.readFileSync(P('data/sources/mieuxvoter_candidats.csv'), 'utf8'));
  for (const w of OVR.withdrawals || []) { const r = rows.find(x => x.candidate_id === w.id); if (r && !r.retrait_candidature) { r.retrait_candidature = w.date; r._wsrc = w; } }
  for (const dcl of OVR.declarations || []) { const r = rows.find(x => x.candidate_id === dcl.id); if (r && !r.annonce_candidature) { r.annonce_candidature = dcl.date; r._dsrc = dcl; } }
  return rows;
}
const ROSTER = roster();
const WITHDRAWN = new Set(ROSTER.filter(r => r.retrait_candidature && r.retrait_candidature <= new Date().toISOString().slice(0, 10)).map(r => r.candidate_id));
const TODAY = toDay(new Date().toISOString());

// ---------- 1. Chargement des sondages 2027 ----------
const normInst = s => s.toLowerCase().replace(/toluna|interactive|bva|fiducial|[^a-z0-9]/g, '');
const excluded = s => cfg.excludeSponsors.some(x => s.toLowerCase().includes(x.toLowerCase()));

function loadPolls() {
  const rows = parseCSV(fs.readFileSync(P('data/sources/mieuxvoter_presidentielle2027.csv'), 'utf8'));
  const byId = new Map();
  for (const r of rows) {
    if (excluded(r.commanditaire)) continue;
    const v = parseFloat(r.intentions); if (!isFinite(v)) continue;
    let p = byId.get(r.poll_id);
    if (!p) {
      p = {
        id: r.poll_id, survey: r.poll_id.replace(/_[^_]+$/, ''), hyp: r.hypothese,
        institute: r.nom_institut, sponsor: r.commanditaire, start: r.debut_enquete, end: r.fin_enquete,
        n: parseInt(r.echantillon) || 1000, round: r.tour.startsWith('2') ? 2 : 1,
        file: r.filename, provisional: false, results: {}
      };
      byId.set(r.poll_id, p);
    }
    p.results[r.candidate_id] = v;
  }
  const polls = [...byId.values()];
  // Sondages trouvés par l'agent, ignorés dès que la base MieuxVoter les contient.
  const agent = readJSON(P('data/agent_polls.json')).polls || [];
  // Un même institut doit porter un seul nom (sinon ses effets sont mesurés en double) : on reprend celui de la base.
  const canon = new Map(polls.map(p => [normInst(p.institute), p.institute]));
  for (const a of agent) a.institute = canon.get(normInst(a.institute)) || a.institute;
  for (const a of agent) {
    const dup = polls.some(p => normInst(p.institute) === normInst(a.institute) && Math.abs(toDay(p.end) - toDay(a.end)) <= 1 && p.round === a.round);
    if (dup || excluded(a.sponsor || '')) continue;
    a.hypotheses.forEach((h, i) => polls.push({
      id: `${a.survey}_${String.fromCharCode(65 + i)}`, survey: a.survey, hyp: h.label || '',
      institute: a.institute, sponsor: a.sponsor, start: a.start, end: a.end, n: a.n || 1000,
      round: a.round, file: '', source: a.source, provisional: true, results: h.results
    }));
  }
  // Poids : racine de la taille d'échantillon, partagé entre les hypothèses d'une même enquête.
  const count = {};
  for (const p of polls) count[p.survey + p.round] = (count[p.survey + p.round] || 0) + 1;
  for (const p of polls) {
    p.t = Math.round((toDay(p.start) + toDay(p.end)) / 2);
    p.w = Math.sqrt(Math.min(p.n, 3000) / 1000) / count[p.survey + p.round];
  }
  return polls;
}

// ---------- 2. Lissage par noyau gaussien ----------
// points : [{t, x, w}] ; renvoie {v, band} pour chaque jour de la grille.
function smooth(points, grid, h) {
  return grid.map(t => {
    let sw = 0, sw2 = 0, sx = 0;
    for (const p of points) {
      const dt = (t - p.t) / h; if (Math.abs(dt) > 3) continue;
      const k = p.w * Math.exp(-0.5 * dt * dt); sw += k; sw2 += k * k; sx += k * p.x;
    }
    if (sw < 0.35) return null;
    const m = sx / sw;
    let sv = 0;
    for (const p of points) {
      const dt = (t - p.t) / h; if (Math.abs(dt) > 3) continue;
      sv += p.w * Math.exp(-0.5 * dt * dt) * (p.x - m) ** 2;
    }
    const neff = sw * sw / sw2;
    const sd = Math.sqrt(sv / sw + 1);              // +1 : plancher d'incertitude d'échantillonnage
    return { v: m, band: 1.96 * sd / Math.sqrt(Math.max(neff, 1)), neff };
  });
}

// ---------- 3. Premier tour : tendances corrigées des effets instituts ----------
function firstRound(polls) {
  const r1 = polls.filter(p => p.round === 1);
  const start = Math.min(...r1.map(p => p.t)), lastPoll = Math.max(...r1.map(p => p.t));
  const end = lastPoll;
  const gridAll = []; for (let t = start; t <= end; t++) gridAll.push(t);
  const ids = {};
  for (const p of r1) for (const c in p.results) ids[c] = (ids[c] || 0) + 1;
  // Au moins 6 tests ; 3 suffisent pour un candidat déclaré (nouvel entrant encore peu testé).
  const dcl = new Set(ROSTER.filter(r => r.annonce_candidature && !r.retrait_candidature).map(r => r.candidate_id));
  const cands = Object.keys(ids).filter(c => ids[c] >= 6 || (dcl.has(c) && ids[c] >= 3));

  const house = {}; // house[c][inst] = effet
  const trends = {};
  const evalAt = (s, t) => s[t - start];
  for (let iter = 0; iter < 3; iter++) {
    for (const c of cands) {
      const pts = r1.filter(p => c in p.results).map(p => ({
        t: p.t, w: p.w, x: p.results[c] - ((house[c] || {})[p.institute] || 0)
      }));
      trends[c] = smooth(pts, gridAll, M.bandwidthDays);
    }
    for (const c of cands) {
      // Effet institut = écart moyen (valeur brute − tendance corrigée), rétréci vers 0, puis centré.
      const acc = {};
      for (const p of r1) {
        if (!(c in p.results) || TODAY - p.t > M.houseEffectWindowDays) continue;
        const tr = evalAt(trends[c], p.t); if (!tr) continue;
        const a = acc[p.institute] || (acc[p.institute] = { s: 0, n: 0 });
        a.s += (p.results[c] - tr.v) * p.w; a.n += p.w;
      }
      const he = {};
      for (const [inst, a] of Object.entries(acc)) he[inst] = a.s / (a.n + M.houseEffectShrink * 0.3);
      const vals = Object.values(he); const mean = vals.reduce((a, b) => a + b, 0) / (vals.length || 1);
      for (const k in he) he[k] -= mean;
      house[c] = he;
    }
  }
  return { r1, start, end, lastPoll, gridAll, cands, ids, trends, house };
}

// ---------- 4. Calibration de l'incertitude sur 2022 ----------
const NAMES22 = {
  'Emmanuel Macron': ['Macron', '#f5a300', 27.85], 'Marine Le Pen': ['Le Pen', '#1f3fbf', 23.15],
  'Jean-Luc Mélenchon': ['Mélenchon', '#e8174a', 21.95], 'Eric Zemmour': ['Zemmour', '#7a4a2b', 7.07],
  'Valérie Pécresse': ['Pécresse', '#2aa8f0', 4.78], 'Yannick Jadot': ['Jadot', '#22b04b', 4.63],
  'Anne Hidalgo': ['Hidalgo', '#ff5fa2', 1.75]
};
function ghosts2022() {
  const rows = parseCSV(fs.readFileSync(P('data/sources/nsppolls_presidentielle2022.csv'), 'utf8'))
    .filter(r => r.tour === 'Premier tour' && NAMES22[r.candidat]);
  const E = toDay(cfg.previousElection.round1);
  const nh = {};
  for (const r of rows) { const k = r.id; nh[k] = nh[k] || new Set(); nh[k].add(r.hypothese); }
  const pts = {};
  for (const r of rows) {
    const t = Math.round((toDay(r.debut_enquete) + toDay(r.fin_enquete)) / 2);
    const w = Math.sqrt(Math.min(parseInt(r.echantillon) || 1000, 3000) / 1000) * (r.rolling === 'True' ? 0.35 : 1) / nh[r.id].size;
    (pts[r.candidat] = pts[r.candidat] || []).push({ t, x: parseFloat(r.intentions), w });
  }
  const daysBack = []; for (let d = 420; d >= 0; d -= 2) daysBack.push(d);
  const series = {}; const calib = [];
  for (const [name, [short, col, result]] of Object.entries(NAMES22)) {
    const s = smooth(pts[name], daysBack.map(d => E - d), 10);
    series[short] = { color: col, result, v: s.map(x => x ? round1(x.v) : null) };
    s.forEach((x, i) => { if (x && x.v >= 3) calib.push({ d: daysBack[i], z2: (result - x.v) ** 2 / x.v }); });
  }
  // Ajustement r(d) = a + b·√d de l'erreur normalisée |résultat − moyenne| / √moyenne.
  const bins = {};
  for (const c of calib) { const k = Math.round(c.d / 20) * 20; (bins[k] = bins[k] || []).push(c.z2); }
  const X = [], Y = [];
  for (const [k, arr] of Object.entries(bins)) { X.push(Math.sqrt(+k)); Y.push(Math.sqrt(arr.reduce((a, b) => a + b, 0) / arr.length)); }
  const mx = X.reduce((a, b) => a + b) / X.length, my = Y.reduce((a, b) => a + b) / Y.length;
  let b = X.reduce((s, x, i) => s + (x - mx) * (Y[i] - my), 0) / X.reduce((s, x) => s + (x - mx) ** 2, 0);
  b = Math.max(b, 0.03); const a = Math.max(my - b * mx, 0.3);
  return { daysBack, series, calib: { a: Math.round(a * 1000) / 1000, b: Math.round(b * 1000) / 1000 } };
}

// ---------- 5. Scénarios (listes exactes de candidats testées) ----------
// Les intentions de vote dépendent de la liste testée : on modélise chaque scénario fréquent séparément.
function scenarios(FR) {
  const win = FR.r1.filter(p => FR.lastPoll - p.t <= 60);
  const groups = {};
  for (const p of win) { const k = Object.keys(p.results).sort().join(','); (groups[k] = groups[k] || []).push(p); }
  const req = (OVR.required || []).filter(r => r.since <= new Date().toISOString().slice(0, 10)).map(r => r.id);
  const top = Object.entries(groups).map(([k, ps]) => ({ k, ps, surveys: new Set(ps.map(p => p.survey)).size }))
    .filter(g => g.surveys >= 3)
    // Listes devenues obsolètes : un candidat retiré, ou sans le candidat désigné d'une primaire.
    .filter(g => { const cs = g.k.split(','); return !cs.some(c => WITHDRAWN.has(c)) && req.every(r => cs.includes(r)); }).sort((a, b) => b.surveys - a.surveys).slice(0, 4);
  const all = new Set(top.flatMap(g => g.k.split(',')));
  const common = [...all].filter(c => top.every(g => g.k.split(',').includes(c)));
  const varying = [...all].filter(c => !common.includes(c));
  return top.map(g => {
    const cs = g.k.split(',');
    const share = cs.map(c => {
      let sw = 0, sx = 0;
      for (const p of g.ps) { const w = p.w * Math.pow(0.5, (FR.lastPoll - p.t) / 21); sw += w; sx += w * (p.results[c] - ((FR.house[c] || {})[p.institute] || 0)); }
      return { c, share: Math.max(0.2, sx / sw) };
    });
    const S = share.reduce((a, b) => a + b.share, 0); share.forEach(x => x.share = x.share * 100 / S);
    const inn = varying.filter(c => cs.includes(c)), out = varying.filter(c => !cs.includes(c));
    return { key: g.k, surveys: g.surveys, last: fromDay(Math.max(...g.ps.map(p => p.t))), with: inn, without: out, set: share.sort((a, b) => b.share - a.share) };
  });
}

function duels(polls, FR) {
  const r2 = polls.filter(p => p.round === 2);
  const pairs = {};
  for (const p of r2) {
    const ks = Object.keys(p.results); if (ks.length !== 2) continue;
    const [A, B] = ks.sort(); const k = A + '|' + B;
    (pairs[k] = pairs[k] || []).push({ t: p.t, w: p.w, x: p.results[A] * 100 / (p.results[A] + p.results[B]), p });
  }
  const out = [];
  for (const [k, pts] of Object.entries(pairs)) {
    const [A, B] = k.split('|');
    const last = Math.max(...pts.map(x => x.t));
    if (FR.lastPoll - last > 120) continue;
    const s = smooth(pts, [last], 21)[0]; if (!s) continue;
    const series = smooth(pts, FR.gridAll.filter((t, i) => i % 3 === 0 && t >= last - 300), 21)
      .map((x, i) => x ? [FR.gridAll.filter((t, i) => i % 3 === 0 && t >= last - 300)[i], round1(x.v)] : null).filter(Boolean);
    out.push({ a: A, b: B, va: round1(s.v), vb: round1(100 - s.v), n: pts.length, last: fromDay(last),
      polls: pts.slice(-8).map(x => ({ inst: x.p.institute, end: x.p.end, va: x.p.results[A], vb: x.p.results[B] })), series });
  }
  return out.sort((x, y) => y.n - x.n);
}

function monteCarlo(set, duelList, calib, FR) {
  const d1 = Math.max(0, R1 - FR.lastPoll), d2 = Math.max(0, R2 - FR.lastPoll);
  const sdOf = m => Math.sqrt(Math.max(m, 1)) * (calib.a + calib.b * Math.sqrt(d1));
  const sd2 = 2.5 + 0.3 * Math.sqrt(d2);
  const cs = set.map(x => x.c), ms = set.map(x => x.share), sds = set.map(x => sdOf(x.share) * (x.k || 1));
  const qual = Object.fromEntries(cs.map(c => [c, 0])); const duelCount = {};
  const N = M.monteCarloDraws;
  for (let k = 0; k < N; k++) {
    const x = ms.map((m, i) => Math.max(0.2, m + sds[i] * randn()));
    const order = x.map((v, i) => [v, i]).sort((a, b) => b[0] - a[0]);
    const A = cs[order[0][1]], B = cs[order[1][1]];
    qual[A]++; qual[B]++;
    const key = [A, B].sort().join('|'); duelCount[key] = (duelCount[key] || 0) + 1;
  }
  const win = Object.fromEntries(cs.map(c => [c, 0])); let covered = 0;
  const duelProbs = Object.entries(duelCount).map(([k, n]) => {
    const [A, B] = k.split('|'); const p = n / N;
    const d = duelList.find(x => x.a === A && x.b === B);
    let pa = null;
    if (d) { pa = normCdf((d.va - 50) / sd2); win[A] += p * pa; win[B] += p * (1 - pa); covered += p; }
    return { a: A, b: B, p: Math.round(p * 1000) / 10, pa: pa === null ? null : Math.round(pa * 1000) / 10 };
  }).sort((x, y) => y.p - x.p);
  return {
    daysToR1: d1, sdParams: { ...calib, sd2: round1(sd2) },
    qualify: cs.map(c => ({ c, p: Math.round(qual[c] / N * 1000) / 10, share: round1(ms[cs.indexOf(c)]), sd: round1(sds[cs.indexOf(c)]) })).sort((a, b) => b.p - a.p),
    duels: duelProbs.slice(0, 8), coverage: Math.round(covered * 1000) / 10,
    win: cs.map(c => ({ c, p: Math.round(win[c] * 1000) / 10 })).filter(x => x.p > 0).sort((a, b) => b.p - a.p)
  };
}

// ---------- 6. Reports implicites (« qui prend des voix à qui ») ----------
// ---------- Reports de voix : calibration du modèle de proximité sur les reports mesurés ----------
// On cherche les réglages (taille, portée de proximité, abstention) qui reproduisent au mieux
// les reports réellement mesurés dans les sondages (section « Reports »).
function calibrate(baseW, T, POS) {
  let cal = { alpha: POS.alpha ?? 0.75, lambda: POS.lambda, abst: POS.abstention }, calib = null;
  const meas = T.filter(tr => POS.positions[tr.c] != null && baseW[tr.c] != null);
  if (meas.length) {
    let best = null;
    for (const alpha of [0, 0.25, 0.5, 0.75, 1]) for (const lambda of [0.4, 0.6, 0.8, 1, 1.2, 1.5, 2, 3]) for (const abst of [0, 0.1, 0.2, 0.3, 0.4]) {
      let err = 0, n = 0;
      for (const tr of meas) {
        const A = Object.keys(baseW).filter(c => c !== tr.c && POS.positions[c] != null);
        const tot = A.reduce((s, c) => s + baseW[c], 0);
        const w = A.map(c => Math.pow(baseW[c], alpha) * Math.exp(-Math.abs(POS.positions[tr.c] - POS.positions[c]) / lambda));
        const sw = w.reduce((s, x) => s + x, 0);
        A.forEach((c, i) => {
          const pred = abst * baseW[c] / tot + (1 - abst) * w[i] / sw;
          const m = ((tr.flows.find(f => f.c === c) || { pts: 0 }).pts) / tr.score;
          err += (pred - m) ** 2; n++;
        });
      }
      if (!best || err < best.err) best = { alpha, lambda, abst, err, n };
    }
    cal = { alpha: best.alpha, lambda: best.lambda, abst: best.abst };
    calib = { n: meas.length, rmse: Math.round(Math.sqrt(best.err / best.n) * 10000) / 100 };
  }
  return { cal, calib };
}

function transfers(FR) {
  const recent = FR.r1.filter(p => FR.lastPoll - p.t <= M.transfersWindowDays);
  const bySurvey = {};
  for (const p of recent) (bySurvey[p.survey] = bySurvey[p.survey] || []).push(p);
  const acc = {};
  for (const hyps of Object.values(bySurvey)) {
    for (const A of hyps) for (const B of hyps) {
      if (A === B) continue;
      const ka = Object.keys(A.results), kb = Object.keys(B.results);
      if (ka.length !== kb.length + 1) continue;
      const missing = ka.filter(c => !(c in B.results));
      if (missing.length !== 1 || !kb.every(c => c in A.results)) continue;
      const X = missing[0]; if (A.results[X] < 2) continue;
      const a = acc[X] || (acc[X] = { n: 0, score: 0, flows: {}, surveys: new Set() });
      a.n++; a.score += A.results[X]; a.surveys.add(A.survey);
      // Chaque report est rapporté aux seules paires où le candidat receveur était testé : un candidat
      // peu testé (ex. entré récemment dans les listes) n'est pas dilué par les paires où il était absent.
      for (const Y of kb) { const f = a.flows[Y] || (a.flows[Y] = { d: 0, x: 0, n: 0 }); f.d += B.results[Y] - A.results[Y]; f.x += A.results[X]; f.n++; }
    }
  }
  return Object.entries(acc).filter(([, a]) => a.n >= 3).map(([X, a]) => {
    const score = a.score / a.n;
    let flows = Object.entries(a.flows).filter(([, f]) => f.n >= 3).map(([Y, f]) => ({ c: Y, share: f.d / f.x, n: f.n }));
    // Les parts viennent de paires différentes : si leur somme dépasse 100 %, on les ramène à 100 %.
    const pos = flows.reduce((t, f) => t + Math.max(f.share, 0), 0);
    if (pos > 1) flows.forEach(f => { if (f.share > 0) f.share /= pos; });
    flows = flows.map(f => ({ c: f.c, pts: round1(f.share * score), pct: Math.round(f.share * 100), pairs: f.n }))
      .filter(f => Math.abs(f.pts) >= 0.2).sort((x, y) => y.pts - x.pts);
    const gained = flows.reduce((s, f) => s + Math.max(f.pts, 0), 0);
    return { c: X, pairs: a.n, surveys: a.surveys.size, score: round1(score), flows, unassigned: round1(Math.max(0, score - gained)) };
  }).sort((x, y) => y.score - x.score);
}

// ---------- 7. Résumé factuel automatique (FR / EN) ----------
const LOC = { fr: 'fr-FR', en: 'en-GB', de: 'de-DE', es: 'es-ES', it: 'it-IT' };
const fmtDate = (s, lang) => new Date(s + 'T12:00:00Z').toLocaleDateString(LOC[lang] || 'en-GB', { day: 'numeric', month: 'long', year: 'numeric' });
const nm = c => (CANDS[c] || { name: c }).name;
const slugify = s => s.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
function summary(stand, mc, polls, FR) {
  const [a, b, c] = stand;
  const sig = (x, y) => (x.v - y.v) > 1.96 * Math.sqrt(x.band ** 2 + y.band ** 2);
  const mover = [...stand].filter(s => s.d30 !== null).sort((x, y) => Math.abs(y.d30) - Math.abs(x.d30))[0];
  const last7 = new Set(polls.filter(p => FR.lastPoll - p.t <= 7 && p.round === 1).map(p => p.survey)).size;
  const lastP = polls.filter(p => p.round === 1).sort((x, y) => y.end.localeCompare(x.end))[0];
  const sg = x => (x > 0 ? '+' : x < 0 ? '−' : '±') + Math.abs(x).toFixed(1).replace('.', ',');
  const sgEn = x => (x > 0 ? '+' : x < 0 ? '−' : '±') + Math.abs(x).toFixed(1);
  const fr = n => n.toFixed(1).replace('.', ',');
  const q = mc.qualify;
  return {
    fr: [
      `${nm(a.c)} reste en tête de la moyenne des sondages avec ${fr(a.v)} % (${sg(a.d30 ?? 0)} pt en 30 jours).`,
      `Pour la deuxième place, ${nm(b.c)} (${fr(b.v)} %) devance ${nm(c.c)} (${fr(c.v)} %) : un écart de ${fr(b.v - c.v)} pt, ${sig(b, c) ? 'statistiquement net' : 'trop faible pour être significatif'}.`,
      mover ? `Mouvement le plus marqué sur un mois : ${nm(mover.c)} (${sg(mover.d30)} pt).` : '',
      cfg.features.probabilities ? `Probabilité de qualification au second tour estimée par le modèle, si les candidats testés se présentent : ${q.slice(0, 3).map(x => `${nm(x.c)} ${fr(x.p)} %`).join(', ')}.` : '',
      `${last7} enquête${last7 > 1 ? 's' : ''} publiée${last7 > 1 ? 's' : ''} sur les 7 derniers jours. Dernière : ${lastP.institute} pour ${lastP.sponsor} (terrain achevé le ${fmtDate(lastP.end, 'fr')}).`
    ].filter(Boolean),
    en: [
      `${nm(a.c)} still leads the polling average at ${a.v.toFixed(1)}% (${sgEn(a.d30 ?? 0)} pts over 30 days).`,
      `In the race for second place, ${nm(b.c)} (${b.v.toFixed(1)}%) is ahead of ${nm(c.c)} (${c.v.toFixed(1)}%): a ${(b.v - c.v).toFixed(1)}-point gap, ${sig(b, c) ? 'statistically clear' : 'too small to be significant'}.`,
      mover ? `Biggest move this month: ${nm(mover.c)} (${sgEn(mover.d30)} pts).` : '',
      cfg.features.probabilities ? `Model probability of reaching the run-off, if all tested candidates run: ${q.slice(0, 3).map(x => `${nm(x.c)} ${x.p.toFixed(1)}%`).join(', ')}.` : '',
      `${last7} survey${last7 > 1 ? 's' : ''} released in the last 7 days. Latest: ${lastP.institute} for ${lastP.sponsor} (fieldwork ended ${fmtDate(lastP.end, 'en')}).`
    ].filter(Boolean),
    de: [
      `${nm(a.c)} führt den Umfragedurchschnitt weiter mit ${fr(a.v)} % an (${sg(a.d30 ?? 0)} Pkt. in 30 Tagen).`,
      `Im Rennen um Platz zwei liegt ${nm(b.c)} (${fr(b.v)} %) vor ${nm(c.c)} (${fr(c.v)} %): ein Abstand von ${fr(b.v - c.v)} Pkt., ${sig(b, c) ? 'statistisch eindeutig' : 'zu gering, um signifikant zu sein'}.`,
      mover ? `Stärkste Bewegung im Monat: ${nm(mover.c)} (${sg(mover.d30)} Pkt.).` : '',
      cfg.features.probabilities ? `Vom Modell geschätzte Chance auf die Stichwahl, sofern alle getesteten Kandidaten antreten: ${q.slice(0, 3).map(x => `${nm(x.c)} ${fr(x.p)} %`).join(', ')}.` : '',
      `${last7} ${last7 === 1 ? 'Umfrage' : 'Umfragen'} in den letzten 7 Tagen veröffentlicht. Zuletzt: ${lastP.institute} für ${lastP.sponsor} (Feldarbeit beendet am ${fmtDate(lastP.end, 'de')}).`
    ].filter(Boolean),
    es: [
      `${nm(a.c)} sigue en cabeza de la media de encuestas con un ${fr(a.v)} % (${sg(a.d30 ?? 0)} pts en 30 días).`,
      `En la carrera por el segundo puesto, ${nm(b.c)} (${fr(b.v)} %) aventaja a ${nm(c.c)} (${fr(c.v)} %): una diferencia de ${fr(b.v - c.v)} pts, ${sig(b, c) ? 'estadísticamente clara' : 'demasiado pequeña para ser significativa'}.`,
      mover ? `Mayor movimiento del mes: ${nm(mover.c)} (${sg(mover.d30)} pts).` : '',
      cfg.features.probabilities ? `Probabilidad de pasar a la segunda vuelta según el modelo, si todos los candidatos evaluados se presentan: ${q.slice(0, 3).map(x => `${nm(x.c)} ${fr(x.p)} %`).join(', ')}.` : '',
      `${last7} ${last7 === 1 ? 'encuesta publicada' : 'encuestas publicadas'} en los últimos 7 días. La última: ${lastP.institute} para ${lastP.sponsor} (trabajo de campo terminado el ${fmtDate(lastP.end, 'es')}).`
    ].filter(Boolean),
    it: [
      `${nm(a.c)} resta in testa alla media dei sondaggi con il ${fr(a.v)}% (${sg(a.d30 ?? 0)} punti in 30 giorni).`,
      `Nella corsa al secondo posto, ${nm(b.c)} (${fr(b.v)}%) precede ${nm(c.c)} (${fr(c.v)}%): uno scarto di ${fr(b.v - c.v)} punti, ${sig(b, c) ? 'statisticamente netto' : 'troppo piccolo per essere significativo'}.`,
      mover ? `Movimento più marcato del mese: ${nm(mover.c)} (${sg(mover.d30)} punti).` : '',
      cfg.features.probabilities ? `Probabilità di arrivare al ballottaggio stimata dal modello, se tutti i candidati testati si presentano: ${q.slice(0, 3).map(x => `${nm(x.c)} ${fr(x.p)}%`).join(', ')}.` : '',
      `${last7} ${last7 === 1 ? 'sondaggio pubblicato' : 'sondaggi pubblicati'} negli ultimi 7 giorni. L'ultimo: ${lastP.institute} per ${lastP.sponsor} (fine rilevazione: ${fmtDate(lastP.end, 'it')}).`
    ].filter(Boolean)
  };
}

// ---------- 8. Fiches instituts ----------
function instituteProfiles(polls) {
  const by = {};
  for (const p of polls) {
    const k = p.institute, s = by[k] || (by[k] = { inst: k, surveys: new Map(), sponsors: {}, hyps: 0 });
    s.hyps++;
    if (!s.surveys.has(p.survey)) { s.surveys.set(p.survey, p); s.sponsors[p.sponsor] = (s.sponsors[p.sponsor] || 0) + 1; }
  }
  return Object.values(by).map(s => {
    const list = [...s.surveys.values()].sort((a, b) => a.end.localeCompare(b.end));
    const ns = list.map(p => p.n).sort((a, b) => a - b);
    const last = list[list.length - 1];
    return { inst: s.inst, surveys: list.length, hyps: s.hyps, first: list[0].end, last: last.end, lastSponsor: last.sponsor,
      medianN: ns[Math.floor(ns.length / 2)], sponsors: Object.entries(s.sponsors).sort((a, b) => b[1] - a[1]).slice(0, 4).map(([k, n]) => ({ k, n })),
      site: (cfg.instituteSites || {})[s.inst] || null };
  }).sort((a, b) => b.surveys - a.surveys);
}

// ---------- 8 bis. Dépendance au bulletin ----------
// Pour chaque candidat : la présence de quel autre candidat change le plus son score ? Mesuré DANS les mêmes
// enquêtes (hypothèses avec et sans ce rival), sur les 60 derniers jours. Signalé si l'écart atteint 3 points.
function ballotDependence(r1, lastPoll) {
  const recent = r1.filter(p => lastPoll - p.t <= 60);
  const bySurvey = new Map();
  for (const p of recent) { if (!bySurvey.has(p.survey)) bySurvey.set(p.survey, []); bySurvey.get(p.survey).push(p); }
  const cands = [...new Set(recent.flatMap(p => Object.keys(p.results)))];
  const out = {};
  for (const c of cands) {
    let best = null;
    for (const r of cands) {
      if (r === c) continue;
      let sw = 0, sWith = 0, sWithout = 0, k = 0;
      for (const hs of bySurvey.values()) {
        const withC = hs.filter(h => h.results[c] != null);
        const a = withC.filter(h => h.results[r] != null), b = withC.filter(h => h.results[r] == null);
        if (!a.length || !b.length) continue;
        const m = xs => xs.reduce((x, h) => x + h.results[c], 0) / xs.length;
        const w = Math.sqrt(Math.min(hs[0].n, 3000) / 1000);
        sw += w; sWith += w * m(a); sWithout += w * m(b); k++;
      }
      if (k < 3) continue;
      const vWith = sWith / sw, vWithout = sWithout / sw, d = vWith - vWithout;
      if (!best || Math.abs(d) > Math.abs(best.diff)) best = { rival: r, with: round1(vWith), without: round1(vWithout), diff: round1(d), surveys: k };
    }
    if (best && Math.abs(best.diff) >= 3) out[c] = best;
  }
  return out;
}

// ---------- 8 ter. Le dernier sondage et les mouvements émergents ----------
// On compare chaque enquête à la précédente du MÊME institut, sur le MÊME bulletin (mêmes candidats principaux) :
// les habitudes de l'institut s'annulent, il reste le mouvement mesuré. Un sondage seul reste à confirmer ;
// un « mouvement émergent » exige au moins deux instituts différents allant dans le même sens en 10 jours.
function instituteDeltas(r1, major) {
  const key = r => Object.keys(r).filter(c => major.has(c)).sort().join(',');
  const surveys = new Map();
  for (const p of r1) { const k = p.institute + '|' + p.end; if (!surveys.has(k)) surveys.set(k, { inst: p.institute, sponsor: p.sponsor, end: p.end, hyps: [] }); surveys.get(k).hyps.push(p.results); }
  const list = [...surveys.values()].sort((a, b) => a.end.localeCompare(b.end));
  const out = [];
  for (const s of list) {
    const prev = list.filter(x => x.inst === s.inst && x.end < s.end && toDay(s.end) - toDay(x.end) <= 75).reverse();
    for (const pv of prev) {
      const acc = {}; let pairs = 0;
      for (const h of s.hyps) { const k = key(h); const m = pv.hyps.filter(x => key(x) === k); if (!m.length) continue; pairs++;
        for (const c of Object.keys(h)) { if (!major.has(c)) continue; const pvv = m.reduce((a, x) => a + x[c], 0) / m.length;
          (acc[c] ||= []).push([h[c], pvv]); } }
      if (!pairs) continue;
      const deltas = Object.entries(acc).map(([c, v]) => { const now = v.reduce((a, x) => a + x[0], 0) / v.length, was = v.reduce((a, x) => a + x[1], 0) / v.length;
        return { c, now: round1(now), prev: round1(was), d: round1(now - was) }; }).sort((a, b) => Math.abs(b.d) - Math.abs(a.d));
      out.push({ inst: s.inst, sponsor: s.sponsor, end: s.end, prevEnd: pv.end, prevSponsor: pv.sponsor, pairs, deltas });
      break;
    }
  }
  return { list, comps: out };
}
function latestAndEmerging(r1, standings) {
  const major = new Set(standings.filter(s => s.v >= 3).map(s => s.c));
  const { list, comps } = instituteDeltas(r1, major);
  const last = list[list.length - 1];
  const latest = last ? (comps.find(x => x.inst === last.inst && x.end === last.end) || { inst: last.inst, sponsor: last.sponsor, end: last.end, deltas: [] }) : null;
  const lastDay = last ? toDay(last.end) : 0;
  const recent = comps.filter(x => lastDay - toDay(x.end) <= 10 && toDay(x.end) - toDay(x.prevEnd) <= 45);
  const emerging = [];
  for (const c of major) {
    const mv = recent.map(x => ({ inst: x.inst, end: x.end, prevEnd: x.prevEnd, d: (x.deltas.find(y => y.c === c) || {}).d })).filter(x => x.d != null);
    for (const dir of [1, -1]) {
      const same = mv.filter(x => x.d * dir >= 1.5), opp = mv.filter(x => x.d * dir <= -1.5);
      const insts = new Set(same.map(x => x.inst));
      // Tous les instituts récents qui ont mesuré ce candidat (pour le compteur « x instituts sur y »).
      const byInst = new Map(); for (const x of [...mv].reverse()) if (!byInst.has(x.inst)) byInst.set(x.inst, x);
      if (insts.size >= 2 && !opp.length) emerging.push({ c, dir: dir > 0 ? 'up' : 'down', n: insts.size, of: byInst.size, avg: round1(same.reduce((a, x) => a + x.d, 0) / same.length), polls: same,
        all: [...byInst.values()].map(x => ({ inst: x.inst, d: x.d })) });
    }
  }
  emerging.sort((a, b) => Math.abs(b.avg) - Math.abs(a.avg));
  // Pour chaque candidat : la dernière comparaison de chaque institut (fiches candidats), sur 45 jours.
  const byCand = {};
  for (const x of [...comps].reverse()) {
    if (lastDay - toDay(x.end) > 45 || toDay(x.end) - toDay(x.prevEnd) > 60) continue;
    for (const y of x.deltas) { const arr = (byCand[y.c] ||= []); if (!arr.some(z => z.inst === x.inst)) arr.push({ inst: x.inst, sponsor: x.sponsor, end: x.end, prevEnd: x.prevEnd, prev: y.prev, now: y.now, d: y.d }); }
  }
  return { latest, emerging, byCand };
}

// ---------- 8 quater. « Si tous étaient candidats » : moyenne ramenée au bulletin complet ----------
// Pour chaque candidat du bulletin de référence (déclarés à 5 % ou plus), on mesure DANS LES MÊMES ENQUÊTES ce qu'il gagne
// quand tel rival est absent (régression à effets fixes par enquête, légèrement régularisée), puis on corrige chaque score
// obtenu sans ce rival. Corrections plafonnées : jamais négatives par rival, et au plus 40 % du score publié au total.
function fullBallot(FR, standings) {
  const R = standings.filter(s => s.declared && s.v >= 5).map(s => s.c);
  if (R.length < 3) return null;
  const T = FR.lastPoll, win = FR.r1.filter(p => T - p.t <= 150);
  const bySurvey = new Map(); for (const p of win) { if (!bySurvey.has(p.survey)) bySurvey.set(p.survey, []); bySurvey.get(p.survey).push(p); }
  const solve = (A, b) => { const n = b.length, M2 = A.map((r, i) => [...r, b[i]]);
    for (let i = 0; i < n; i++) { let m = i; for (let k = i + 1; k < n; k++) if (Math.abs(M2[k][i]) > Math.abs(M2[m][i])) m = k; [M2[i], M2[m]] = [M2[m], M2[i]];
      const d = M2[i][i] || 1e-9; for (let k = i; k <= n; k++) M2[i][k] /= d;
      for (let r = 0; r < n; r++) if (r !== i) { const f = M2[r][i]; for (let k = i; k <= n; k++) M2[r][k] -= f * M2[i][k]; } }
    return M2.map(r => r[n]); };
  const beta = {};
  for (const c of R) {
    const riv = R.filter(r => r !== c), k = riv.length, XtX = riv.map(() => Array(k).fill(0)), Xty = Array(k).fill(0);
    for (const hs0 of bySurvey.values()) {
      const hs = hs0.filter(p => c in p.results); if (hs.length < 2) continue;
      const X = hs.map(p => riv.map(r => r in p.results ? 0 : 1)), y = hs.map(p => p.results[c]);
      const mx = riv.map((_, j) => X.reduce((a, x) => a + x[j], 0) / X.length), my = y.reduce((a, v) => a + v, 0) / y.length;
      X.forEach((x, i) => { const xc = x.map((v, j) => v - mx[j]), yc = y[i] - my;
        for (let a = 0; a < k; a++) { Xty[a] += xc[a] * yc; for (let b2 = 0; b2 < k; b2++) XtX[a][b2] += xc[a] * xc[b2]; } });
    }
    for (let a = 0; a < k; a++) XtX[a][a] += 3;          // régularisation : un effet peu mesuré reste proche de zéro
    const b = solve(XtX, Xty);
    beta[c] = Object.fromEntries(riv.map((r, j) => [r, Math.max(0, round1(b[j]))]));
  }
  const rows = R.map(c => {
    let num = 0, den = 0;
    for (const p of FR.r1) {
      if (!(c in p.results)) continue; const dt = (T - p.t) / M.bandwidthDays; if (Math.abs(dt) > 3) continue;
      const raw = p.results[c], adj = Math.min(raw * 0.4, R.filter(r => r !== c && !(r in p.results)).reduce((a, r) => a + beta[c][r], 0));
      const he = (FR.house[c] || {})[p.institute] || 0, k = p.w * Math.exp(-0.5 * dt * dt);
      num += k * (raw - adj - he); den += k;
    }
    return { c, v: den ? round1(num / den) : null, avg: (standings.find(s => s.c === c) || {}).v };
  }).filter(r => r.v != null).sort((a, b) => b.v - a.v);
  // Les effets les plus forts, pour l'explication.
  const top = R.flatMap(c => Object.entries(beta[c]).map(([r, v]) => ({ c, r, v }))).filter(x => x.v >= 1).sort((a, b) => b.v - a.v).slice(0, 6);
  return { ref: R, rows, top };
}

// ---------- 9. Assemblage ----------
function build() {
  const polls = loadPolls();
  const FR = firstRound(polls);
  const G = ghosts2022();
  const nowI = FR.lastPoll - FR.start;
  const recentIds = {};
  for (const p of FR.r1) if (FR.lastPoll - p.t <= 45) for (const c in p.results) recentIds[c] = (recentIds[c] || 0) + p.w;
  const recentTot = FR.r1.filter(p => FR.lastPoll - p.t <= 45).reduce((s, p) => s + p.w, 0);

  // Candidats déclarés (fichier MieuxVoter : annonce sans retrait) : toujours affichés, même peu testés.
  const declared = new Set(ROSTER.filter(r => r.annonce_candidature && !r.retrait_candidature).map(r => r.candidate_id));
  const standings = FR.cands.map(c => {
    const presence = round1((recentIds[c] || 0) / recentTot * 100);
    if (WITHDRAWN.has(c)) return null;
    if (presence < 15 && !declared.has(c)) return null;
    // Dernière valeur disponible (un candidat peu testé peut ne pas avoir de moyenne à la date du jour).
    let i = nowI; while (i >= 0 && !FR.trends[c][i]) i--;
    if (i < 0 || nowI - i > 120) return null;
    const cur = FR.trends[c][i];
    const at = d => FR.trends[c][i - d] ? FR.trends[c][i - d].v : null;
    const d7 = at(7), d30 = at(30);
    const lastTest = FR.r1.filter(p => c in p.results).map(p => p.end).sort().pop();
    return { c, v: round1(cur.v), band: round1(cur.band), d7: d7 === null ? null : round1(cur.v - d7), d30: d30 === null ? null : round1(cur.v - d30),
      presence, declared: declared.has(c), lastTest, stale: nowI - i > 0 ? fromDay(FR.start + i) : null };
  }).filter(Boolean).sort((a, b) => b.v - a.v);

  // Séries (pas de 2 jours) pour tous les candidats testés au moins 6 fois.
  const step = 2, idx = FR.gridAll.map((t, i) => i).filter(i => (FR.gridAll.length - 1 - i) % step === 0);
  const series = {};
  for (const c of FR.cands) {
    const s = FR.trends[c];
    if (!idx.some(i => s[i])) continue;
    series[c] = { v: idx.map(i => s[i] ? round1(s[i].v) : null), b: idx.map(i => s[i] ? round1(s[i].band) : null) };
  }
  const D = duels(polls, FR);
  const SC = scenarios(FR).map(sc => ({ ...sc, mc: monteCarlo(sc.set, D, G.calib, FR) }));
  // Scénario « tous les candidats déclarés » : construit par nous, pour qu'aucun candidat déclaré
  // ne soit absent des probabilités parce que les instituts le testent peu. Incertitude majorée
  // pour les candidats peu testés (moyenne calculée sur moins de sondages).
  // Base : la liste testée par les instituts qui contient le plus de candidats déclarés ;
  // on y ajoute les déclarés absents, avec leur moyenne, pris proportionnellement sur les autres.
  const decl = standings.filter(x => x.declared);
  const base = [...SC].sort((a, b) => b.set.filter(x => decl.some(d => d.c === x.c)).length - a.set.filter(x => decl.some(d => d.c === x.c)).length || b.surveys - a.surveys)[0];
  const added = decl.filter(d => !base.set.some(x => x.c === d.c));
  // Les déclarés absents de cette liste y sont ajoutés avec leur moyenne, en prenant leurs voix
  // surtout à leurs voisins politiques (même modèle de proximité, calibré sur les reports mesurés),
  // et non uniformément sur tout le monde.
  const T = transfers(FR);
  const POS = readJSON(P('data/positions.json'));
  const { cal, calib } = calibrate(Object.fromEntries(base.set.map(x => [x.c, x.share])), T, POS);
  // Niveaux d'AUJOURD'HUI : la liste de base ne sert qu'à savoir qui est sur le bulletin. Les parts de cette liste
  // (souvent mesurées il y a plusieurs semaines) sont remplacées par l'estimation actuelle « si tous étaient candidats »
  // quand elle existe, sinon par la moyenne actuelle ; puis ramenées à 100.
  const FB = fullBallot(FR, standings);
  const nowV = c => { const r = FB && FB.rows.find(x => x.c === c); if (r) return r.v; const s = standings.find(x => x.c === c); return s ? s.v : null; };
  const cur = Object.fromEntries(base.set.map(x => [x.c, nowV(x.c) ?? x.share]));
  { const t = Object.values(cur).reduce((a, b) => a + b, 0); for (const c in cur) cur[c] *= 100 / t; }
  for (const a0 of [...added].map(a => ({ ...a, v: nowV(a.c) ?? a.v })).sort((x, y) => y.v - x.v)) { const a = a0;
    // Les candidats dont l'estimation « si tous étaient candidats » existe tiennent déjà compte de cet ajout : on n'y touche pas.
    const anch = c => FB && FB.rows.some(x => x.c === c);
    const cs = Object.keys(cur).filter(c => !anch(c)), tot = cs.reduce((s, c) => s + cur[c], 0);
    const pa = POS.positions[a.c];
    const k = cs.map(c => pa != null && POS.positions[c] != null ? Math.pow(cur[c], cal.alpha) * Math.exp(-Math.abs(pa - POS.positions[c]) / cal.lambda) : 0);
    const sk = k.reduce((s, x) => s + x, 0);
    cs.forEach((c, i) => {
      const w = sk ? cal.abst * cur[c] / tot + (1 - cal.abst) * k[i] / sk : cur[c] / tot;
      cur[c] = Math.max(0.2, cur[c] - (anch(a.c) ? Math.min(a.v, cs.reduce((t, x) => t + cur[x], 0) * 0.3) : a.v) * w);
    });
    cur[a.c] = a.v;
  }
  // Quand l'estimation « si tous étaient candidats » existe (régression sur toutes les listes, effets d'enquête fixes),
  // elle fixe directement les grands candidats ; les autres déclarés gardent leur moyenne, réduite pour tenir dans
  // ce qui reste (réduction plafonnée à 30 %), puis l'ensemble est ramené à 100.
  if (FB && FB.rows.length) {
    const ids = [...new Set([...base.set.map(x => x.c), ...added.map(a => a.c)])].filter(c => !WITHDRAWN.has(c));
    const fixed = Object.fromEntries(FB.rows.filter(r => ids.includes(r.c)).map(r => [r.c, r.v]));
    const others = ids.filter(c => !(c in fixed)).map(c => [c, nowV(c) ?? cur[c] ?? 0]);
    const sf = Object.values(fixed).reduce((a, b) => a + b, 0), so = others.reduce((a, [, v]) => a + v, 0);
    const k = so > 0 ? Math.max(0.7, Math.min(1, (100 - sf) / so)) : 1;
    for (const c in cur) delete cur[c];
    Object.assign(cur, fixed); for (const [c, v] of others) cur[c] = v * k;
  }
  const S0 = Object.values(cur).reduce((x, y) => x + y, 0);
  const allScen = { key: 'all', label: { fr: 'Tous les candidats déclarés', en: 'All declared candidates', de: 'Alle erklärten Kandidaten', es: 'Todos los candidatos declarados', it: 'Tutti i candidati dichiarati' }, model: true,
    surveys: base.surveys, last: base.last, with: [], without: [], added: added.map(x => x.c), from: base.key,
    set: Object.entries(cur).map(([c, v]) => {
      const ad = added.find(x => x.c === c);
      return { c, share: v * 100 / S0, k: ad ? 1 + 0.6 * (1 - Math.min(ad.presence, 100) / 100) : 1 };
    }).sort((a, b) => b.share - a.share) };
  allScen.mc = monteCarlo(allScen.set, D, G.calib, FR);
  // Synthèse : moyenne des scénarios pondérée par leur fréquence récente.
  const totS = SC.reduce((a, s) => a + s.surveys, 0);
  const agg = (field) => {
    const m = {};
    for (const s of SC) for (const x of s.mc[field]) m[x.c] = (m[x.c] || 0) + x.p * s.surveys / totS;
    return Object.entries(m).map(([c, p]) => ({ c, p: round1(p) })).sort((a, b) => b.p - a.p);
  };
  // Chances de qualification : calculées sur le bulletin « tous les candidats déclarés », pour que tout candidat déclaré
  // (même rarement testé, comme Lisnard) soit pris en compte selon son niveau réel. À défaut, synthèse des listes testées.
  const mc = allScen && allScen.mc ? { ...allScen.mc, coverage: round1(SC.reduce((a, s) => a + s.mc.coverage * s.surveys / totS, 0)), basis: 'all' }
    : { ...SC[0].mc, qualify: agg('qualify'), win: agg('win'), coverage: round1(SC.reduce((a, s) => a + s.mc.coverage * s.surveys / totS, 0)) };

  // Effets instituts (candidats principaux uniquement).
  const top = standings.slice(0, 7).map(s => s.c);
  const insts = [...new Set(FR.r1.filter(p => TODAY - p.t <= M.houseEffectWindowDays).map(p => p.institute))];
  const house = insts.map(i => ({ inst: i, n: new Set(FR.r1.filter(p => p.institute === i && TODAY - p.t <= M.houseEffectWindowDays).map(p => p.survey)).size,
    he: Object.fromEntries(top.map(c => [c, FR.house[c] && FR.house[c][i] !== undefined ? round1(FR.house[c][i]) : null])) }))
    .filter(h => h.n >= 2).sort((a, b) => b.n - a.n);

  // Liste des enquêtes (les 40 plus récentes).
  const surveys = {};
  for (const p of polls) {
    const s = surveys[p.survey] || (surveys[p.survey] = { id: p.survey, inst: p.institute, sponsor: p.sponsor, start: p.start, end: p.end, n: p.n, file: p.file, source: p.source || null, provisional: p.provisional, hyps: [] });
    s.hyps.push({ round: p.round, r: p.results });
  }
  const surveyList = Object.values(surveys).sort((a, b) => b.end.localeCompare(a.end) || a.inst.localeCompare(b.inst)).slice(0, 40);

  // Événements : déclarations / retraits (fichier candidats) + événements manuels.
  const ev = readJSON(P('data/events.json')).events.map(e => ({ ...e, kind: 'event' }));
  for (const r of ROSTER) {
    if (!series[r.candidate_id] && !r._wsrc && !r._dsrc) continue;
    if (r.annonce_candidature) ev.push({ date: r.annonce_candidature, c: r.candidate_id, kind: 'in', fr: `${r.complete_name} annonce sa candidature`, en: `${r.complete_name} announces candidacy`, source: r._dsrc?.source });
    if (r.retrait_candidature) ev.push({ date: r.retrait_candidature, c: r.candidate_id, kind: 'out', fr: r._wsrc?.fr || `${r.complete_name} retire sa candidature`, en: r._wsrc?.en || `${r.complete_name} withdraws`, source: r._wsrc?.source });
  }
  const events = ev.filter(e => toDay(e.date) >= FR.start && toDay(e.date) <= TODAY).sort((a, b) => a.date.localeCompare(b.date));

  const cands = {};
  // Tous les candidats testés (même rarement : ils peuvent apparaître dans le simulateur « Et si… »).
  for (const c of new Set([...Object.keys(series), ...D.flatMap(d => [d.a, d.b]), ...Object.keys(FR.ids || {})])) {
    // Candidat absent de data/candidates.json : nom, nom court et parti repris de la base MieuxVoter (jamais l'identifiant brut).
    const mv = MVC[c];
    const k = CANDS[c] || (mv ? { name: mv.complete_name, short: mv.surname || mv.complete_name, party: mv.parti || '' } : { name: c, short: c, party: '' });
    cands[c] = { name: k.name, short: k.short || k.name, party: k.party || '', color: color(c), colorDark: k.colorDark || color(c), n: FR.ids[c] || 0, slug: slugify(k.name) };
  }

  const out = {
    generated: new Date().toISOString(), asOf: FR.r1.map(p => p.end).sort().pop(),
    election: cfg.election, site: { name: cfg.siteName, nameEn: cfg.siteNameEn, author: cfg.author, url: cfg.siteUrl, donate: cfg.donate, contact: cfg.contact, api: cfg.api, turnstile: cfg.turnstileSiteKey || '' },
    quiz: readJSON(P('data/quiz.json')),
    features: cfg.features,
    debates: readJSON(P('data/debates.json')).debates,
    instituteProfiles: instituteProfiles(polls),
    counts: { surveys: new Set(polls.map(p => p.survey)).size, hypotheses: polls.length, institutes: new Set(polls.map(p => p.institute)).size,
      provisional: new Set(polls.filter(p => p.provisional).map(p => p.survey)).size },
    cands, standings,
    days: idx.map(i => fromDay(FR.gridAll[i])), series,
    institutes: [...new Set(FR.r1.map(p => p.institute))],
    points: Object.fromEntries(Object.keys(series).map(c => [c, FR.r1.filter(p => c in p.results)
      .map(p => [fromDay(p.t), p.results[c], [...new Set(FR.r1.map(q => q.institute))].indexOf(p.institute), p.provisional ? 1 : 0])])),
    scenarios: [...SC, allScen].map(s => ({ ...s, set: s.set.map(x => ({ c: x.c, share: round1(x.share) })) })),
    mc, duels: (() => { const rk = c => { const i = standings.findIndex(s => s.c === c); return i < 0 ? 99 : i; };
      // Duels classés selon le rang actuel du challenger (le mieux placé d'abord), non-déclarés en dernier.
      const dcl = c => (standings.find(s => s.c === c) || {}).declared;
      return [...D].map(d => ({ ...d, undeclared: !dcl(d.a) || !dcl(d.b) })).sort((x, y) => (x.undeclared - y.undeclared) || Math.max(rk(x.a), rk(x.b)) - Math.max(rk(y.a), rk(y.b))); })(),
    // Candidats déclarés à 5 % ou plus pour lesquels aucun institut n'a testé de duel face au premier du classement.
    duelsMissing: (() => { const lead = standings[0] && standings[0].c; return standings.filter(s => s.declared && s.v >= 5 && s.c !== lead && !D.some(d => [d.a, d.b].includes(lead) && [d.a, d.b].includes(s.c))).map(s => s.c); })(),
    transfers: T, house, surveys: surveyList, events,
    ghosts: { daysBack: G.daysBack, series: G.series, round1: cfg.previousElection.round1 },
    concerns: readJSON(P('data/concerns.json')),
    ballot: ballotDependence(FR.r1, FR.lastPoll),
    pulse: latestAndEmerging(FR.r1, standings),
    fullBallot: FB,
    certainty: fs.existsSync(P('data/certainty.json')) ? readJSON(P('data/certainty.json')) : null,
    newsletter: { formUrl: (cfg.newsletter || {}).formUrl || '' },
    summary: null
  };
  out.summary = summary(standings, mc, polls, FR);

  // ---------- V2 : détecteur de bascule, baromètre, sondage décrypté, ce qui a changé ----------
  const MOM = momentum(FR, standings);
  const cross = crossings(standings, MOM);
  const open = openness(allScen && allScen.mc ? [allScen] : SC, standings);
  const dec = decode(FR, standings, SC);
  const histPath = P('data/history.json');
  const hist0 = fs.existsSync(histPath) ? readJSON(histPath) : [];
  const today = new Date().toISOString().slice(0, 10);
  out.changes = signals({ MOM, cross, dec, hist: hist0, today, qualify: mc.qualify, nm, features: cfg.features, fmtDate, standings, FR, G: { ...G, daysToR1: R1 - FR.lastPoll }, transfers: T, open });
  const hist = updateHistory(hist0, today, { asOf: out.asOf, open: open.open,
    q: Object.fromEntries(mc.qualify.map(x => [x.c, x.p])), v: Object.fromEntries(standings.map(x => [x.c, x.v])) });
  writeJSON(histPath, hist, true);
  // ---------- « Et si… ? » : listes testées, base, positions ----------
  {
    const req = (OVR.required || []).filter(r => r.since <= new Date().toISOString().slice(0, 10)).map(r => r.id);
    const win = FR.r1.filter(p => FR.lastPoll - p.t <= 90);
    const groups = {};
    for (const p of win) { const k = Object.keys(p.results).sort().join(','); (groups[k] = groups[k] || []).push(p); }
    const tested = Object.entries(groups).map(([k, ps]) => ({ k, ps, surveys: new Set(ps.map(p => p.survey)).size }))
      .filter(g => g.surveys >= 2).filter(g => { const cs = g.k.split(','); return !cs.some(c => WITHDRAWN.has(c)) && req.every(r => cs.includes(r)); })
      .map(g => {
        // Écart mesuré DANS la même enquête : score dans cette liste moins score dans la liste la plus large
        // de la même enquête. On compare ainsi le même échantillon, au même moment, chez le même institut :
        // ni l'ancienneté des sondages ni les effets instituts ne faussent le résultat, et l'écart
        // s'applique à la moyenne d'aujourd'hui (et non un niveau parfois vieux de plusieurs semaines).
        const cs = g.k.split(','), acc = {}, paired = new Set(), gone = {};
        for (const p of g.ps) {
          const full = FR.r1.filter(q => q.survey === p.survey && q !== p && Object.keys(q.results).length > cs.length && cs.every(c => c in q.results))
            .sort((a, b) => Object.keys(b.results).length - Object.keys(a.results).length)[0];
          if (!full) continue;
          paired.add(p.survey);
          const w = p.w * Math.pow(0.5, (FR.lastPoll - p.t) / 45);
          for (const c of cs) { const a = acc[c] = acc[c] || { sw: 0, sx: 0 }; a.sw += w; a.sx += w * (p.results[c] - full.results[c]); }
          // Score, dans la liste large, des candidats absents de cette liste : sert à remettre l'écart
          // à l'échelle d'aujourd'hui (un candidat retiré qui pesait 13 % alors mais 9 % aujourd'hui libère moins de voix).
          for (const x in full.results) if (!cs.includes(x)) { const a = gone[x] = gone[x] || { sw: 0, sx: 0 }; a.sw += w; a.sx += w * full.results[x]; }
        }
        const delta = {};
        for (const c in acc) delta[c] = round1(acc[c].sx / acc[c].sw);
        const goneBy = {}; for (const x in gone) goneBy[x] = round1(gone[x].sx / gone[x].sw);
        return { cs, delta, gone: goneBy, surveys: paired.size, last: fromDay(Math.max(...g.ps.map(p => p.t))) };
      }).filter(g => g.surveys >= 2);
    out.whatif = {
      // Simulateur : seulement les candidats suivis (classement). Un nom testé de façon marginale (ex. une seule hypothèse
      // d'un institut) est retiré et ses quelques voix réparties à proportion entre les autres.
      base: (() => { const kept = allScen.set.filter(x => standings.some(s => s.c === x.c)); const tot = allScen.set.reduce((a, x) => a + x.share, 0), k = kept.reduce((a, x) => a + x.share, 0) || 1;
        return kept.map(x => ({ c: x.c, v: round1(x.share * tot / k), band: (standings.find(s => s.c === x.c) || { band: 1.5 }).band })); })(),
      tested, pos: POS.positions, ...cal, calib, source: POS.source
    };
  }
  out.momentum = Object.fromEntries(Object.entries(MOM).map(([c, m]) => { const { slope, se, sd30, ...r } = m; return [c, r]; }));
  out.crossings = cross; out.openness = { ...open, hist: hist.map(h => [h.d, h.open]) }; out.decoded = dec;
  // Effets instituts pour chaque candidat (pages candidats).
  out.houseAll = Object.fromEntries(standings.map(s => [s.c, Object.fromEntries(Object.entries(FR.house[s.c] || {}).map(([i, v]) => [i, round1(v)]))]));
  out.recentPolls = Object.fromEntries(standings.map(s => {
    const by = new Map();
    for (const p of FR.r1.filter(p => s.c in p.results)) {
      const e = by.get(p.survey) || { inst: p.institute, sponsor: p.sponsor, end: p.end, lo: 99, hi: 0, h: 0 };
      e.lo = Math.min(e.lo, p.results[s.c]); e.hi = Math.max(e.hi, p.results[s.c]); e.h++; by.set(p.survey, e);
    }
    return [s.c, [...by.values()].sort((a, b) => b.end.localeCompare(a.end)).slice(0, 10)];
  }));
  // Plan du site et robots.txt pour Google.
  const siteBase = cfg.siteUrl.replace(/\/$/, '');
  fs.writeFileSync(P('site/sitemap.xml'), `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n  <url><loc>${siteBase}/</loc><lastmod>${out.asOf}</lastmod><changefreq>daily</changefreq></url>\n  <url><loc>${siteBase}/?lang=en</loc><lastmod>${out.asOf}</lastmod><changefreq>daily</changefreq></url>\n</urlset>\n`);
  fs.writeFileSync(P('site/robots.txt'), `User-agent: *\nAllow: /\nSitemap: ${siteBase}/sitemap.xml\n`);
  // Image d'aperçu des partages : les réseaux sociaux exigent une adresse absolue.
  const idxPath = P('site/index.html'), html = fs.readFileSync(idxPath, 'utf8');
  const fixed = html.replace(/<meta property="og:image" content="[^"]*">/, `<meta property="og:image" content="${cfg.siteUrl.replace(/\/$/, '')}/${fs.existsSync(P('site/share/carte-du-jour.png')) ? 'share/carte-du-jour.png' : 'og.png'}">`);
  // Numéro de version sur les fichiers CSS/JS : le navigateur recharge les nouvelles versions au lieu de garder l'ancienne en cache.
  const ver = Date.now().toString(36);
  const busted = fixed.replace(/(href|src)="((?:styles\.css|app\.js|debate\.js|i18n(?:-[a-z]+)?\.js))(?:\?v=[^"]*)?"/g, `$1="$2?v=${ver}"`);
  if (busted !== html) fs.writeFileSync(idxPath, busted);
  fs.mkdirSync(P('site/data'), { recursive: true });
  writeJSON(P('site/data/site.json'), out);
  console.log(`OK — ${out.counts.surveys} enquêtes, ${out.counts.hypotheses} hypothèses, dernier terrain ${out.asOf}`);
  console.log('Tête :', standings.slice(0, 6).map(s => `${s.c} ${s.v}±${s.band} (30j ${s.d30})`).join(' | '));
  console.log('Qualif :', mc.qualify.slice(0, 5).map(q => `${q.c} ${q.p}%`).join(' | '), '| couverture duels', mc.coverage + '%');
  console.log('Calibration 2022 :', JSON.stringify(G.calib), 'sd2', mc.sdParams.sd2);
}

// Pendant la période d'interdiction légale (veille et jour du scrutin), aucune mise à jour.
const now = Date.now();
if (cfg.election.blackout.some(b => now >= Date.parse(b.from) && now <= Date.parse(b.to)) && !process.env.FORCE) {
  console.log('Période de réserve électorale : aucune mise à jour (loi n° 77-808, art. 11).');
} else build();
