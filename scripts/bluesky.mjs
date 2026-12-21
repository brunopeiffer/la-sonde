// La Sonde — publication automatique sur Bluesky, une fois par jour, avec un format différent chaque jour
// (voir scripts/social.mjs). Jamais deux fois le même texte en deux semaines.
// Secrets GitHub requis : BSKY_HANDLE (ex. la-sonde.bsky.social) et BSKY_APP_PASSWORD (mot de passe d'application).
// Variables utiles : DRY=1 (essai à blanc, écrit les images dans site/share/essai-*.png), FORCE=1, FORMAT=duels.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { readJSON, writeJSON } from './lib.mjs';
import { buildPosts, BY_DAY, ALT, dayIndex, parisDate } from './social.mjs';

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const P = (...a) => path.join(ROOT, ...a);
const cfg = readJSON(P('config.json'));
const { BSKY_HANDLE, BSKY_APP_PASSWORD, FORCE, DRY, FORMAT } = process.env;
const exit = m => { console.log('Bluesky : ' + m); process.exit(0); };

if (cfg.features.bluesky === false) exit('désactivé dans config.json.');
if (!DRY && (!BSKY_HANDLE || !BSKY_APP_PASSWORD)) exit('secrets absents, rien à publier.');
const now = new Date();
// Réserve électorale (loi n° 77-808, art. 11) : aucune publication.
if (cfg.election.blackout.some(b => now >= Date.parse(b.from) && now <= Date.parse(b.to))) exit('période de réserve électorale, aucune publication.');

const D = readJSON(P('site/data/site.json'));
const statePath = P('data/bsky_state.json');
const st = fs.existsSync(statePath) ? readJSON(statePath) : {};
const today = parisDate(now);
if (!FORCE && !DRY && st.day === today) exit('déjà publié aujourd\'hui.');

const seg = new Intl.Segmenter('fr', { granularity: 'grapheme' });
const len = s => [...seg.segment(s)].length;
const hash = s => crypto.createHash('sha1').update(s).digest('hex').slice(0, 12);
const recent = (st.history || []).filter(h => (now - Date.parse(h.at)) / 864e5 < 14).map(h => h.hash);

// Format du jour, puis les suivants si celui-ci manque de données ou se répète.
const posts = buildPosts(D, now);
const odd = Math.floor((now - Date.UTC(2026, 0, 5)) / (7 * 864e5)) % 2 === 1;
const fmtOf = k => { const f = BY_DAY[k % 7]; return odd && ALT[f] ? ALT[f] : f; };
const order = FORMAT ? [FORMAT] : [...new Set([0, 1, 2, 3, 4, 5, 6].flatMap(k => [fmtOf(dayIndex(now) + k)]).concat(Object.values(ALT)))];
let key, post;
for (const k of order) {
  const p = posts[k];
  if (!p || (!p.svg && !fs.existsSync(P(p.png)))) continue;
  if (!FORCE && !FORMAT && recent.includes(hash(p.text))) continue;
  key = k; post = p; break;
}
if (!post) exit('aucun format nouveau aujourd\'hui (tout a déjà été publié récemment).');

// Réglages (config.json → bluesky) : hashtags ajoutés à chaque post, et comptes Bluesky des instituts
// et médias à citer, ex. "mentions": {"Elabe": "elabe.bsky.social", "BFMTV": "bfmtv.com"}.
const BC = cfg.bluesky || {};
const TAGS = (BC.hashtags || ['Présidentielle2027', 'sondage']).map(t => '#' + t.replace(/^#/, ''));
const MENT = BC.mentions || {};

// Nouveau sondage intégré depuis le dernier post : publié en réponse au post du jour (fil),
// en citant l'institut et le média quand leur compte Bluesky est renseigné.
const newest = [...(D.surveys || [])].sort((x, y) => y.end.localeCompare(x.end))[0];
const fd = d => new Date(d + 'T12:00:00Z').toLocaleDateString('fr-FR', { day: 'numeric', month: 'long' });
let replyText = '';
if (newest && newest.id !== st.lastSurvey) {
  let who = `${newest.inst} pour ${newest.sponsor}`;
  for (const [name, handle] of Object.entries(MENT)) who = who.replace(new RegExp(`\\b${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'i'), '@' + handle.replace(/^@/, ''));
  replyText = `🆕 Nouveau sondage intégré à la moyenne : ${who}, terrain du ${fd(newest.start)} au ${fd(newest.end)}, ${newest.n.toLocaleString('fr-FR')} personnes interrogées.\nLe détail : la-sonde.fr/#sondages`;
  while (len(replyText) > 300) replyText = replyText.replace(/,[^,]*\.\n/, '.\n');
}
// Image « ce qui bouge » jointe à la réponse quand le nouveau sondage se compare au précédent du même institut.
const PL = D.pulse && D.pulse.latest;
const latestImg = replyText && PL && PL.deltas && PL.deltas.length && PL.inst === newest.inst && PL.end === newest.end && fs.existsSync(P('site/share/dernier-sondage.png')) ? P('site/share/dernier-sondage.png') : null;
if (latestImg) {
  const big = PL.deltas.filter(x => Math.abs(x.d) >= 1.5).slice(0, 3).map(x => `${(D.cands[x.c] || {}).short || x.c} ${x.d > 0 ? '+' : '−'}${String(Math.abs(x.d)).replace('.', ',')}`).join(', ');
  const alt = `📊 ${newest.inst} : ce qui bouge par rapport à son sondage précédent${big ? ` (${big})` : ''}. Un sondage seul reste à confirmer.\n`;
  if (len(alt + replyText) <= 300) replyText = alt + replyText;
}

// Texte ≤ 300 caractères : texte du format + lien + hashtags (les hashtags sautent s'ils ne tiennent pas).
const shown = post.link.replace(/^https?:\/\//, '').replace(/\/$/, '');
const tagLine = TAGS.join(' ');
let tail = `\n${shown}\n${tagLine}`;
if (len(post.text + tail) > 300) tail = `\n${shown}`;
let text = post.text;
while (len(text + tail) > 300) text = text.replace(/\s*\S+$/, '…').replace(/……$/, '…');
text += tail;

// Image : PNG existant (carte du jour) ou SVG du format rendu en PNG.
async function png() {
  if (!post.svg) return fs.readFileSync(P(post.png));
  const { Resvg } = await import('@resvg/resvg-js');
  const fontFiles = ['Inter-Regular.ttf', 'Inter-SemiBold.ttf', 'Inter-ExtraBold.ttf'].map(f => P('scripts/fonts', f));
  return new Resvg(post.svg, { font: { fontFiles, loadSystemFonts: false, defaultFontFamily: 'Inter' }, fitTo: { mode: 'width', value: 1200 } }).render().asPng();
}

if (DRY) {
  fs.mkdirSync(P('site/share'), { recursive: true });
  try { fs.writeFileSync(P(`site/share/essai-${key}.png`), await png()); } catch (e) { console.log('(image non rendue : ' + e.message + ')'); }
  exit(`essai à blanc, format « ${key} » (${len(text)} car.) :\n${text}${replyText ? `\n\n↳ réponse en fil (${len(replyText)} car.)${latestImg ? ' + image dernier-sondage.png' : ''} :\n${replyText}` : ''}`);
}

const enc = new TextEncoder();
// Liens, hashtags et mentions cliquables (« facets », positions en octets UTF-8).
async function facetsOf(t) {
  const pos = i => enc.encode(t.slice(0, i)).length, out = [];
  for (const m of t.matchAll(/\b((?:la-sonde\.fr)(?:\/[^\s]*)?)/g)) {
    const u = 'https://' + m[1].replace(/[.,;:)]+$/, '');
    out.push({ index: { byteStart: pos(m.index), byteEnd: pos(m.index) + enc.encode(m[1].replace(/[.,;:)]+$/, '')).length }, features: [{ $type: 'app.bsky.richtext.facet#link', uri: m.index === t.lastIndexOf(shown) ? post.link : u }] });
  }
  for (const m of t.matchAll(/(^|\s)(#[\p{L}\p{N}_]+)/gu)) { const i = m.index + m[1].length; out.push({ index: { byteStart: pos(i), byteEnd: pos(i) + enc.encode(m[2]).length }, features: [{ $type: 'app.bsky.richtext.facet#tag', tag: m[2].slice(1) }] }); }
  for (const m of t.matchAll(/@([a-z0-9][a-z0-9.-]+\.[a-z]{2,})/gi)) {
    try {
      const r = await fetch(`https://public.api.bsky.app/xrpc/com.atproto.identity.resolveHandle?handle=${m[1]}`);
      if (!r.ok) continue;
      const { did } = await r.json();
      out.push({ index: { byteStart: pos(m.index), byteEnd: pos(m.index) + enc.encode(m[0]).length }, features: [{ $type: 'app.bsky.richtext.facet#mention', did }] });
    } catch { /* mention ignorée */ }
  }
  return out;
}

const API = 'https://bsky.social/xrpc/';
async function call(method, body, token, type = 'application/json') {
  const r = await fetch(API + method, { method: 'POST', headers: { 'Content-Type': type, ...(token ? { Authorization: 'Bearer ' + token } : {}) },
    body: type === 'application/json' ? JSON.stringify(body) : body });
  if (!r.ok) throw new Error(`${method} ${r.status} ${await r.text()}`);
  return r.json();
}
try {
  const img = await png();
  const s = await call('com.atproto.server.createSession', { identifier: BSKY_HANDLE, password: BSKY_APP_PASSWORD });
  const { blob } = await call('com.atproto.repo.uploadBlob', img, s.accessJwt, 'image/png');
  const rec = await call('com.atproto.repo.createRecord', { repo: s.did, collection: 'app.bsky.feed.post', record: {
    $type: 'app.bsky.feed.post', text, createdAt: now.toISOString(), langs: ['fr'], facets: await facetsOf(text),
    embed: { $type: 'app.bsky.embed.images', images: [{ alt: post.alt.slice(0, 1000), image: blob, aspectRatio: { width: 1200, height: 630 } }] } } }, s.accessJwt);
  if (replyText) {
    try {
      const ref = { uri: rec.uri, cid: rec.cid };
      let embed;
      if (latestImg) { const up = await call('com.atproto.repo.uploadBlob', fs.readFileSync(latestImg), s.accessJwt, 'image/png');
        embed = { $type: 'app.bsky.embed.images', images: [{ alt: `Écarts entre le nouveau sondage ${PL.inst} et le précédent du même institut, par candidat`, image: up.blob, aspectRatio: { width: 1200, height: 630 } }] }; }
      await call('com.atproto.repo.createRecord', { repo: s.did, collection: 'app.bsky.feed.post', record: {
        $type: 'app.bsky.feed.post', text: replyText, createdAt: new Date().toISOString(), langs: ['fr'], facets: await facetsOf(replyText), reply: { root: ref, parent: ref }, ...(embed ? { embed } : {}) } }, s.accessJwt);
      console.log('Bluesky : réponse « nouveau sondage » publiée');
    } catch (e) { console.log('Bluesky : réponse non publiée (' + e.message.slice(0, 120) + ')'); }
  }
  const history = [...(st.history || []), { at: now.toISOString(), format: key, hash: hash(post.text) }].slice(-30);
  writeJSON(statePath, { day: today, asOf: D.asOf, lastSurvey: newest?.id, postedAt: now.toISOString(), uri: rec.uri, format: key, history }, true);
  console.log(`Bluesky : publié (format « ${key} »)`, rec.uri);
} catch (e) {
  console.log('Bluesky : échec (' + e.message.slice(0, 200) + ')');
}
