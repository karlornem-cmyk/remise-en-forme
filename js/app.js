import { EXERCISES, EQUIPMENT, PAIN_ZONES, STATS, INTERESTS, FORMATS, CATALOG, TITLES, ACHIEVEMENTS } from './data.js';

// ---------- Stockage ----------
const KEY = 'remise-en-forme:v1';

const freshState = () => ({
  profile: null, // { name, level: 0|1|2, interests: [], formats: [] }
  xp: 0,
  stats: { force: 0, endurance: 0, souplesse: 0, savoir: 0 },
  daily: { date: null, challenges: [] },
  cultureDaily: { date: null, ids: [] }, // suggestions fixées pour le mois (date = AAAA-MM)
  weekly: { week: null, quests: [] },
  library: {}, // id -> 'todo' | 'done'
  hidden: [], // suggestions écartées
  achievements: [],
  streak: { count: 0, last: null, best: 0 },
  counters: { challenges: 0, fullDays: 0, exo: {}, done: { livre: 0, doc: 0, film: 0 }, cultureMinutes: 0, quests: 0 },
  log: [], // { t, kind, label, xp, stat, exo, amount }
  settings: { reminders: ['08:00', '12:30', '18:30'], notifications: false, lastFired: {} },
});

function load() {
  try {
    const raw = localStorage.getItem(KEY);
    if (!raw) return freshState();
    const s = JSON.parse(raw);
    const base = freshState();
    return { ...base, ...s, stats: { ...base.stats, ...s.stats }, counters: { ...base.counters, ...s.counters, done: { ...base.counters.done, ...(s.counters?.done || {}) } }, settings: { ...base.settings, ...s.settings } };
  } catch {
    return freshState();
  }
}

let state = load();
const save = () => {
  try { localStorage.setItem(KEY, JSON.stringify(state)); } catch {}
  shareStatus();
  syncPush();
};

// ---------- Notifications push (envoyées par le serveur Supabase, même appli fermée) ----------
const PUSH_URL = 'https://rjnrnzszzkzjxbynqftk.supabase.co/functions/v1/push';
var pushSub = null;
var lastPushSync = '';
var pushTimer = null;
const b64ToBytes = str => {
  const b = atob((str + '='.repeat((4 - str.length % 4) % 4)).replace(/-/g, '+').replace(/_/g, '/'));
  return Uint8Array.from(b, c => c.charCodeAt(0));
};
const pushApi = body => fetch(PUSH_URL, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }).then(r => r.json());
const pushPayload = () => ({
  reminders: state.settings.reminders,
  tz: Intl.DateTimeFormat().resolvedOptions().timeZone,
  doneDate: allDoneToday() ? dayKey() : null,
});

async function setupPush() {
  if (!state.settings.notifications || !('Notification' in window) || Notification.permission !== 'granted') return false;
  const reg = await swReg();
  if (!reg || !('pushManager' in reg)) return false;
  try {
    let sub = await reg.pushManager.getSubscription();
    if (!sub) {
      const { publicKey } = await pushApi({ action: 'key' });
      sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: b64ToBytes(publicKey) });
    }
    const payload = pushPayload();
    const res = await pushApi({ action: 'subscribe', subscription: sub.toJSON(), ...payload });
    if (!res.ok) throw new Error(res.error || 'abonnement refusé');
    pushSub = sub;
    lastPushSync = JSON.stringify(payload);
    if (!state.settings.push) { state.settings.push = true; save(); if (tab === 'reglages') render(); }
    return true;
  } catch (e) {
    console.warn('push', e);
    return false;
  }
}

// Prévient le serveur quand les défis sont faits ou que les heures de rappel changent
function syncPush() {
  if (!pushSub) return;
  const payload = pushPayload();
  const key = JSON.stringify(payload);
  if (key === lastPushSync) return;
  clearTimeout(pushTimer);
  pushTimer = setTimeout(() => {
    pushApi({ action: 'status', endpoint: pushSub.endpoint, ...payload })
      .then(res => { lastPushSync = key; if (res.known === false) setupPush(); })
      .catch(() => {});
  }, 800);
}

async function testNotification() {
  if (pushSub) {
    try {
      const res = await pushApi({ action: 'test', endpoint: pushSub.endpoint });
      if (res.result === 'ok') { toast('Notification envoyée', 'Elle arrive dans quelques secondes.'); return; }
    } catch {}
    toast('Le serveur n\'a pas pu envoyer la notification', 'Essaie de désactiver puis réactiver les notifications.');
    return;
  }
  notify('⚔️ Un défi t\'attend !', nextChallengeText());
}

// Le service worker n'a pas accès au localStorage : on lui laisse l'état du jour dans un cache dédié
function shareStatus() {
  if (!('caches' in window)) return;
  const status = { date: state.daily.date, allDone: allDoneToday(), push: !!state.settings.push };
  caches.open('remise-en-forme-status')
    .then(c => c.put('status.json', new Response(JSON.stringify(status), { headers: { 'Content-Type': 'application/json' } })))
    .catch(() => {});
}

// ---------- Utilitaires ----------
const $ = sel => document.querySelector(sel);
const esc = str => String(str).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const pad = n => String(n).padStart(2, '0');
const dayKey = (d = new Date()) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const weekKey = (d = new Date()) => {
  const x = new Date(d); x.setHours(0, 0, 0, 0);
  x.setDate(x.getDate() - ((x.getDay() + 6) % 7)); // lundi
  return dayKey(x);
};
const daysBetween = (a, b) => Math.round((new Date(b) - new Date(a)) / 86400000);

// Générateur pseudo-aléatoire déterministe (mêmes défis toute la journée)
function seeded(seedStr) {
  let h = 1779033703 ^ seedStr.length;
  for (let i = 0; i < seedStr.length; i++) { h = Math.imul(h ^ seedStr.charCodeAt(i), 3432918353); h = (h << 13) | (h >>> 19); }
  return () => { h = Math.imul(h ^ (h >>> 16), 2246822507); h = Math.imul(h ^ (h >>> 13), 3266489909); return ((h ^= h >>> 16) >>> 0) / 4294967296; };
}
const shuffle = (arr, rnd = Math.random) => { const a = [...arr]; for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(rnd() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; } return a; };

// ---------- Niveaux ----------
const xpToReach = lvl => Math.round(100 * Math.pow(lvl - 1, 1.6)); // XP totale pour atteindre lvl
function levelInfo(xp = state.xp) {
  let lvl = 1;
  while (xp >= xpToReach(lvl + 1)) lvl++;
  const cur = xpToReach(lvl), next = xpToReach(lvl + 1);
  return { lvl, into: xp - cur, need: next - cur, pct: Math.min(100, ((xp - cur) / (next - cur)) * 100) };
}
const titleFor = lvl => [...TITLES].reverse().find(t => lvl >= t.level).title;

// ---------- Gain d'XP ----------
// Saisies bien-être : rapportent de l'XP mais ne suffisent pas à garder la série
const PASSIVE = new Set(['water', 'water-goal', 'sleep', 'weigh', 'review']);
function gain(xp, stat, label, extra = {}) {
  const before = levelInfo().lvl;
  state.xp += xp;
  if (stat) state.stats[stat] += xp;
  state.log.unshift({ t: Date.now(), xp, stat, label, ...extra });
  state.log = state.log.slice(0, 2000);
  if (!PASSIVE.has(extra.kind)) touchStreak();
  toast(`+${xp} XP${stat ? ' · ' + STATS[stat].icon + ' ' + STATS[stat].name : ''}`, label);
  checkQuests();
  checkKcal();
  const after = levelInfo().lvl;
  if (after > before) levelUp(after);
  checkAchievements();
  save();
}

function touchStreak() {
  const today = dayKey();
  const s = state.streak;
  if (s.last === today) return;
  s.count = s.last && daysBetween(s.last, today) === 1 ? s.count + 1 : 1;
  s.last = today;
  s.best = Math.max(s.best, s.count);
  const bonus = STREAK_BONUS[s.count];
  if (bonus) {
    state.xp += bonus;
    state.log.unshift({ t: Date.now(), xp: bonus, label: `🔥 Série de ${s.count} jours`, kind: 'streak' });
    setTimeout(() => toast(`🔥 ${s.count} jours d'affilée ! +${bonus} XP`, 'Bonus de série', 'gold'), 700);
  }
}
// Bonus d'XP aux paliers de série
const STREAK_BONUS = { 3: 30, 7: 100, 14: 200, 30: 500, 60: 800, 100: 1500, 365: 5000 };
const nextStreakBonus = n => { const k = Object.keys(STREAK_BONUS).map(Number).find(k => k > n); return k ? { days: k, xp: STREAK_BONUS[k] } : null; };
function currentStreak() {
  const s = state.streak;
  if (!s.last) return 0;
  return daysBetween(s.last, dayKey()) <= 1 ? s.count : 0;
}

// ---------- Profil physique ----------
const body = () => state.profile?.body || {};
const bmi = () => { const b = body(); return b.weight && b.height ? b.weight / ((b.height / 100) ** 2) : null; };
// Âge et corpulence modèrent un peu les quantités
function adaptMult() {
  const b = body();
  let m = 1;
  if (b.age >= 65) m *= 0.7; else if (b.age >= 50) m *= 0.85;
  const i = bmi();
  if (i && i >= 30) m *= 0.9;
  return m;
}
const avoidImpact = () => { const i = bmi(); return (i && i >= 30) || body().age >= 65; };
// Exercice possible en défi du jour : pas de zone douloureuse sollicitée, pas de sauts si déconseillés
// Matériel possédé : { halteres: 10, elastique: true, ... } (nombre = charge en kg)
const gear = () => state.profile?.equipment || {};
const ownedEquip = ex => (ex.equip || []).find(id => gear()[id]);
const hasEquip = ex => !ex.equip || !!ownedEquip(ex);
// Charge plus lourde que la référence du niveau -> moins de répétitions (et inversement)
function loadMult(ex) {
  const id = ownedEquip(ex);
  const eq = EQUIPMENT.find(e => e.id === id);
  const kg = gear()[id];
  if (!eq?.weighted || typeof kg !== 'number') return 1;
  return Math.min(1.5, Math.max(0.6, eq.ref[fitness()] / kg));
}
function equipLabel(ex) {
  const id = ownedEquip(ex);
  const eq = EQUIPMENT.find(e => e.id === id);
  if (!eq) return '';
  const kg = gear()[id];
  return `${eq.icon} ${eq.label}${eq.weighted && typeof kg === 'number' ? ` ${kg} kg` : ''}`;
}
function allowed(ex) {
  if (ex.daily === false) return false;
  if (!hasEquip(ex)) return false;
  const pains = body().pains || [];
  if ((ex.zones || []).some(z => pains.includes(z))) return false;
  if (ex.impact && avoidImpact()) return false;
  return true;
}
// Calories estimées : MET × poids (kg) × durée (h)
function kcalFor(ex, amount) {
  const w = body().weight;
  if (!w || !ex.met) return null;
  const minutes = ex.unit === 'min' ? amount : ex.unit === 's' ? amount / 60 : amount * (ex.sec || 3) / 60;
  return Math.max(1, Math.round(ex.met * w * minutes / 60));
}
function weekKcal() {
  const since = new Date(weekKey() + 'T00:00:00').getTime();
  return state.log.filter(l => l.t >= since && l.kcal).reduce((a, l) => a + l.kcal, 0);
}
const KCAL_XP = 150;
function checkKcal() {
  const goal = body().kcalGoal;
  const wk = weekKey();
  if (!goal || state.kcalRewarded === wk || weekKcal() < goal) return;
  state.kcalRewarded = wk;
  state.xp += KCAL_XP;
  state.log.unshift({ t: Date.now(), xp: KCAL_XP, label: `Objectif calories atteint : ${goal} kcal`, kind: 'kcal-goal' });
  setTimeout(() => toast(`🔥 Objectif calories atteint ! +${KCAL_XP} XP`, `${goal} kcal brûlées cette semaine`, 'gold'), 1100);
}
// Recalcule les défis du jour après un changement de profil, sauf si l'un d'eux est déjà validé
let lastRefreshToast = 0;
function refreshDaily() {
  const quiet = Date.now() - lastRefreshToast < 5000; // un seul message quand on remplit plusieurs champs
  lastRefreshToast = Date.now();
  if (state.daily.date === dayKey() && state.daily.challenges.some(c => c.done)) {
    if (!quiet) toast('Profil enregistré', 'Tes défis seront adaptés dès demain.');
    return;
  }
  state.daily.date = null;
  ensureDaily();
  if (!quiet) toast('Profil enregistré', 'Tes défis du jour sont adaptés.');
}

// ---------- Défis du jour ----------
const fitness = () => state.profile?.level ?? 0;
function scaledAmount(ex) {
  const lvl = levelInfo().lvl;
  const mult = (1 + Math.min(lvl - 1, 30) * 0.04) * adaptMult() * loadMult(ex); // +4 % par niveau, plafonné
  const raw = Math.max(1, ex.base[fitness()] * mult);
  return ex.unit === 'min' || raw < 20 ? Math.round(raw) : Math.round(raw / 5) * 5;
}
const xpFor = (ex, amount) => Math.max(5, Math.round(amount * ex.xp));

function ensureDaily() {
  const today = dayKey();
  if (state.daily.date === today) return;
  const rnd = seeded(today + (state.profile?.name || ''));
  let pool = EXERCISES.filter(allowed);
  if (pool.length < 3) pool = EXERCISES.filter(e => e.daily !== false && !(e.zones || []).length && !e.impact);
  // Un défi de force, un d'endurance, un au hasard (souvent souplesse)
  const picks = [];
  for (const stat of ['force', 'endurance', rnd() < 0.5 ? 'souplesse' : null]) {
    const free = e => !picks.includes(e);
    // Pour la force et l'endurance, une chance sur 2,5 de piocher d'abord un exercice avec ton matériel
    const withGear = pool.filter(e => e.equip && free(e) && (!stat || e.stat === stat));
    const ex = (stat && withGear.length && rnd() < 0.4 ? shuffle(withGear, rnd)[0] : null) || shuffle(pool.filter(e => free(e) && (!stat || e.stat === stat)), rnd)[0] || shuffle(pool.filter(free), rnd)[0];
    if (ex) picks.push(ex);
  }
  state.daily = {
    date: today,
    challenges: picks.map(ex => { const amount = scaledAmount(ex); return { exo: ex.id, amount, xp: xpFor(ex, amount), done: false }; }),
  };
  save();
}

// Remplace un défi non fait par un autre exercice du même type (sans toucher à la série ni à l'XP)
function swapChallenge(i, dropGear) {
  const c = state.daily.challenges[i];
  if (!c || c.done) return;
  const old = EXERCISES.find(e => e.id === c.exo);
  if (dropGear && old.equip) {
    const eq = { ...gear() };
    for (const id of old.equip) delete eq[id];
    state.profile.equipment = eq;
  }
  const used = state.daily.challenges.map(x => x.exo);
  state.daily.swapped = [...new Set([...(state.daily.swapped || []), old.id])];
  const pool = EXERCISES.filter(e => allowed(e) && !used.includes(e.id) && !state.daily.swapped.includes(e.id));
  const same = pool.filter(e => e.stat === old.stat);
  const next = shuffle(same.length ? same : pool)[0];
  if (!next) { toast('Pas d\'autre exercice disponible', 'Coche plus de matériel ou retire une douleur dans les réglages.'); return; }
  const amount = scaledAmount(next);
  state.daily.challenges[i] = { exo: next.id, amount, xp: xpFor(next, amount), done: false };
  save(); render();
  toast(dropGear ? 'Matériel retiré de ton profil' : 'Exercice changé', `${next.icon} ${next.name} : ${amount} ${next.unit}`);
}

function completeChallenge(i) {
  const c = state.daily.challenges[i];
  if (!c || c.done) return;
  const ex = EXERCISES.find(e => e.id === c.exo);
  c.done = true;
  state.counters.challenges++;
  state.counters.exo[ex.id] = (state.counters.exo[ex.id] || 0) + c.amount;
  let xp = c.xp;
  const all = state.daily.challenges.every(x => x.done);
  if (all) { state.counters.fullDays++; xp += 50; }
  gain(xp, ex.stat, `${ex.name} : ${c.amount} ${ex.unit}${all ? ' · bonus journée complète +50' : ''}`, { kind: 'exo', exo: ex.id, amount: c.amount, kcal: kcalFor(ex, c.amount) || undefined });
  render();
}

function logFree(exoId, amount) {
  const ex = EXERCISES.find(e => e.id === exoId);
  amount = Math.max(1, Math.min(10000, Math.round(amount)));
  state.counters.exo[ex.id] = (state.counters.exo[ex.id] || 0) + amount;
  gain(xpFor(ex, amount), ex.stat, `Activité libre · ${ex.name} : ${amount} ${ex.unit}`, { kind: 'exo', exo: ex.id, amount, kcal: kcalFor(ex, amount) || undefined });
  render();
}

// ---------- Quêtes hebdo ----------
const QUEST_POOL = [
  { id: 'pompes', make: lvl => ({ label: `Faire ${[60, 120, 200][lvl]} pompes`, target: [60, 120, 200][lvl], metric: 'exo:pompes' }) },
  { id: 'squats', make: lvl => ({ label: `Faire ${[100, 200, 300][lvl]} squats`, target: [100, 200, 300][lvl], metric: 'exo:squats' }) },
  { id: 'jours', make: () => ({ label: 'Être actif 5 jours cette semaine', target: 5, metric: 'activeDays' }) },
  { id: 'defis', make: () => ({ label: 'Valider 12 défis du jour', target: 12, metric: 'challenges' }) },
  { id: 'oeuvre', make: () => ({ label: 'Terminer un livre, un film ou un documentaire', target: 1, metric: 'works' }) },
  { id: 'lecture', make: () => ({ label: 'Lire ou regarder 120 minutes', target: 120, metric: 'minutes' }) },
  { id: 'pas', make: lvl => ({ label: `Marcher ${[30000, 45000, 60000][lvl].toLocaleString('fr')} pas`, target: [30000, 45000, 60000][lvl], metric: 'steps' }) },
  { id: 'gainage', make: lvl => ({ label: `Cumuler ${[3, 5, 8][lvl]} min de gainage`, target: [180, 300, 480][lvl], metric: 'exo:gainage', unit: 's' }) },
];

function ensureWeekly() {
  const wk = weekKey();
  if (state.weekly.week === wk) return;
  const rnd = seeded('w' + wk);
  const fit = shuffle(QUEST_POOL.filter(q => !['oeuvre', 'lecture'].includes(q.id)), rnd).slice(0, 2);
  const cult = shuffle(QUEST_POOL.filter(q => ['oeuvre', 'lecture'].includes(q.id)), rnd)[0];
  state.weekly = { week: wk, quests: [...fit, cult].map(q => ({ id: q.id, ...q.make(fitness()), xp: 200, done: false })) };
  save();
}

const MONTH_POOL = [
  { id: 'livre-mois', make: () => ({ label: 'Terminer un livre ce mois-ci', target: 1, metric: 'books' }) },
  { id: 'jours-mois', make: () => ({ label: 'Être actif 20 jours ce mois-ci', target: 20, metric: 'activeDays' }) },
  { id: 'pas-mois', make: lvl => ({ label: `Marcher ${[150000, 200000, 250000][lvl].toLocaleString('fr')} pas ce mois-ci`, target: [150000, 200000, 250000][lvl], metric: 'steps' }) },
  { id: 'defis-mois', make: () => ({ label: 'Valider 60 défis du jour ce mois-ci', target: 60, metric: 'challenges' }) },
  { id: 'eau-mois', make: () => ({ label: 'Atteindre ton objectif d\'eau 15 jours', target: 15, metric: 'waterDays' }) },
  { id: 'oeuvres-mois', make: () => ({ label: 'Terminer 3 œuvres (livres, films, docs)', target: 3, metric: 'works' }) },
];
function ensureMonthly() {
  const m = monthKey();
  if (state.monthly?.month === m) return;
  const rnd = seeded('m' + m);
  const picks = [MONTH_POOL[0], ...shuffle(MONTH_POOL.slice(1), rnd).slice(0, 2)];
  state.monthly = { month: m, quests: picks.map(q => ({ id: q.id, ...q.make(fitness()), xp: 500, done: false })) };
  save();
}

function questProgress(q, since = new Date(state.weekly.week + 'T00:00:00').getTime()) {
  const logs = state.log.filter(l => l.t >= since);
  if (q.metric === 'steps') return logs.filter(l => l.kind === 'steps').reduce((a, l) => a + l.amount, 0);
  if (q.metric === 'books') return logs.filter(l => l.kind === 'work' && l.workType === 'livre').length;
  if (q.metric === 'waterDays') return logs.filter(l => l.kind === 'water-goal').length;
  if (q.metric.startsWith('exo:')) { const id = q.metric.slice(4); return logs.filter(l => l.exo === id).reduce((a, l) => a + l.amount, 0); }
  if (q.metric === 'activeDays') return new Set(logs.filter(l => !PASSIVE.has(l.kind) && l.kind !== 'streak').map(l => dayKey(new Date(l.t)))).size;
  if (q.metric === 'challenges') return logs.filter(l => l.kind === 'exo' && !l.label.startsWith('Activité libre')).length;
  if (q.metric === 'works') return logs.filter(l => l.kind === 'work').length;
  if (q.metric === 'minutes') return logs.filter(l => l.kind === 'minutes').reduce((a, l) => a + l.amount, 0);
  return 0;
}

const monthStart = () => new Date(state.monthly.month + '-01T00:00:00').getTime();
function checkQuests() {
  const all = [...state.weekly.quests.map(q => [q, undefined]), ...(state.monthly?.quests || []).map(q => [q, monthStart()])];
  for (const [q, since] of all) {
    if (!q.done && questProgress(q, since) >= q.target) {
      q.done = true;
      state.counters.quests++;
      if (since) state.counters.monthlyQuests = (state.counters.monthlyQuests || 0) + 1;
      state.xp += q.xp;
      state.log.unshift({ t: Date.now(), xp: q.xp, label: `Quête accomplie : ${q.label}`, kind: 'quest' });
      setTimeout(() => toast(`📜 Quête accomplie ! +${q.xp} XP`, q.label, 'gold'), 900);
    }
  }
}

// ---------- Succès ----------
function checkAchievements() {
  const lvl = levelInfo().lvl;
  for (const a of ACHIEVEMENTS) {
    if (!state.achievements.includes(a.id) && a.check(state, lvl)) {
      state.achievements.push(a.id);
      setTimeout(() => toast(`🏆 Succès débloqué : ${a.name}`, a.desc, 'gold'), 1400);
    }
  }
}

// ---------- Culture ----------
// Suggestions du mois : choisies une fois par mois. Une œuvre faite n'est pas remplacée,
// une œuvre écartée (« Changer ») est échangée contre une autre du même format.
const monthKey = (d = new Date()) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}`;
function dailySuggestions() {
  const today = monthKey();
  if (state.cultureDaily?.date !== today) {
    const formats = state.profile.formats.length ? state.profile.formats : FORMATS.map(f => f.id);
    const ids = formats.flatMap(f => suggestions(f).slice(0, 2).map(i => i.id));
    state.cultureDaily = { date: today, ids };
    save();
  }
  return state.cultureDaily.ids
    .map(id => CATALOG.find(i => i.id === id))
    .filter(i => i && !state.library[i.id] && !state.hidden.includes(i.id));
}

// Goûts appris des avis : un thème noté 4-5 étoiles remonte, 1-2 étoiles descend
function tagPrefs() {
  const pref = {};
  for (const [id, rv] of Object.entries(state.reviews || {})) {
    const item = CATALOG.find(i => i.id === id);
    if (!item || !rv.stars) continue;
    const w = rv.stars >= 4 ? 0.6 : rv.stars <= 2 ? -0.6 : 0;
    for (const t of item.tags) pref[t] = (pref[t] || 0) + w;
  }
  return pref;
}
function suggestions(type) {
  const ints = state.profile?.interests || [];
  const pref = tagPrefs();
  const score = item => item.tags.filter(t => ints.includes(t)).length + item.tags.reduce((a, t) => a + Math.max(-1.2, Math.min(1.2, pref[t] || 0)), 0);
  return CATALOG
    .filter(i => (!type || i.type === type) && !state.library[i.id] && !state.hidden.includes(i.id))
    .map(i => ({ i, s: score(i) + seeded(i.id + monthKey())() * 0.9 }))
    .filter(x => x.s >= 0.8 || ints.length === 0)
    .sort((a, b) => b.s - a.s)
    .map(x => x.i);
}

function openReview(id) {
  const item = CATALOG.find(i => i.id === id);
  if (!item) return;
  const rv = (state.reviews || {})[id] || {};
  let stars = rv.stars || 0;
  const el = document.createElement('div');
  el.className = 'levelup';
  const draw = () => {
    el.innerHTML = `<div class="levelup-card review-card"><h2>${esc(item.title)}</h2><p class="muted small">${esc(item.by)}</p>
      <p>Qu'en as-tu pensé ?</p>
      <div class="stars">${[1, 2, 3, 4, 5].map(n => `<button class="star ${n <= stars ? 'on' : ''}" data-star="${n}" aria-label="${n} étoile${n > 1 ? 's' : ''}">★</button>`).join('')}</div>
      <textarea id="review-note" rows="3" maxlength="500" placeholder="Ton avis, une citation, ce que tu en retiens… (facultatif)">${esc(rv.note || '')}</textarea>
      <p class="muted small">Tes notes affinent tes prochaines suggestions.${rv.stars ? '' : ' +10 XP pour ton premier avis sur cette œuvre.'}</p>
      <div class="row" style="justify-content:center"><button class="btn ghost" data-review="later">Plus tard</button><button class="btn primary" data-review="save" ${stars ? '' : 'disabled'}>Enregistrer</button></div></div>`;
  };
  draw();
  el.addEventListener('click', e => {
    const st = e.target.closest('[data-star]');
    if (st) { const note = el.querySelector('#review-note').value; stars = +st.dataset.star; rv.note = note; draw(); return; }
    const b = e.target.closest('[data-review]');
    if (!b) return;
    e.stopPropagation();
    if (b.dataset.review === 'save' && stars) {
      const firstTime = !(state.reviews || {})[id]?.stars;
      state.reviews = state.reviews || {};
      state.reviews[id] = { stars, note: el.querySelector('#review-note').value.trim().slice(0, 500), t: Date.now() };
      el.remove();
      if (firstTime) gain(10, 'savoir', `✍️ Avis sur ${item.title} : ${'★'.repeat(stars)}`, { kind: 'review' });
      else { save(); toast('Avis mis à jour'); }
      render();
    } else el.remove();
  });
  document.body.appendChild(el);
}

function setWork(id, status) {
  const item = CATALOG.find(i => i.id === id);
  if (!item) return;
  if (status === 'hide') {
    state.hidden.push(id);
    const ids = state.cultureDaily.ids;
    const next = suggestions(item.type).find(i => !ids.includes(i.id));
    const pos = ids.indexOf(id);
    if (next && pos >= 0) ids.splice(pos, 1, next.id);
    save(); render();
    toast(next ? 'Suggestion changée' : 'Plus d\'autre suggestion de ce type', next ? next.title : 'Ajoute des centres d\'intérêt dans les réglages.');
    return;
  }
  if (status === 'done' && state.library[id] !== 'done') {
    state.library[id] = 'done';
    state.counters.done[item.type]++;
    const f = FORMATS.find(f => f.id === item.type);
    gain(f.xp, 'savoir', `${f.icon} Terminé : ${item.title}`, { kind: 'work', workType: item.type });
    setTimeout(() => openReview(id), 400);
  } else if (status === 'todo') {
    state.library[id] = 'todo';
    save();
    toast('Ajouté à ta liste', item.title);
  } else if (status === 'remove') {
    delete state.library[id];
    save();
  }
  render();
}

// ---------- Pas ----------
// On saisit le total du jour (celui du podomètre) ; l'XP porte sur les pas ajoutés depuis la dernière saisie
const STEP_GOAL_XP = 30;
const stepsToday = () => (state.steps || {})[dayKey()] || 0;
const stepGoal = () => body().stepGoal || 8000;
function logSteps(total) {
  total = Math.max(0, Math.min(100000, Math.round(total)));
  state.steps = state.steps || {};
  state.stepsCredited = state.stepsCredited || {};
  const prev = state.stepsCredited[dayKey()] || 0; // pas déjà récompensés aujourd'hui (une correction à la baisse ne fait pas regagner d'XP)
  state.steps[dayKey()] = total;
  const diff = total - prev;
  if (diff > 0) state.stepsCredited[dayKey()] = total;
  if (diff <= 0) { save(); render(); toast('Pas corrigés', `${total.toLocaleString('fr')} pas aujourd'hui`); return; }
  const w = body().weight;
  const kcal = w ? Math.round(diff * 0.04 * w / 70) : undefined;
  let xp = Math.max(1, Math.round(diff / 200)); // 10 000 pas = 50 XP
  const reached = prev < stepGoal() && total >= stepGoal();
  if (reached) xp += STEP_GOAL_XP;
  state.counters.steps = (state.counters.steps || 0) + diff;
  gain(xp, 'endurance', `👣 ${diff.toLocaleString('fr')} pas (total ${total.toLocaleString('fr')})${reached ? ` · objectif atteint +${STEP_GOAL_XP}` : ''}`, { kind: 'steps', amount: diff, kcal: kcal || undefined });
  render();
}

function stepsCard() {
  const n = stepsToday(), goal = stepGoal();
  return `<section class="card">
      <div class="row-between"><h2>👣 Mes pas du jour</h2><span class="tag xp">${n >= goal ? '✅' : `+${STEP_GOAL_XP} XP à ${goal.toLocaleString('fr')}`}</span></div>
      ${bar(Math.min(100, (n / goal) * 100), n >= goal ? 'var(--gold)' : 'var(--accent2)')}
      <div class="muted small">${n.toLocaleString('fr')} / ${goal.toLocaleString('fr')} pas · 10 000 pas = 50 XP</div>
      <div class="row" style="margin-top:8px">
        <input id="steps-input" type="number" inputmode="numeric" min="0" max="100000" placeholder="Total du jour" style="flex:1">
        <button class="btn primary" data-action="steps">Enregistrer</button>
      </div>
      <p class="muted small">Recopie le total du jour indiqué par ton appli de pas. Tu peux le mettre à jour plusieurs fois : seuls les nouveaux pas rapportent de l'XP.</p>
    </section>`;
}

// ---------- Bien-être : eau, sommeil, poids ----------
const WATER_GOAL = 8;
const waterToday = () => (state.water || {})[dayKey()] || 0;
function addWater(delta) {
  state.water = state.water || {};
  state.waterCredited = state.waterCredited || {};
  const d = dayKey();
  const n = Math.max(0, Math.min(20, waterToday() + delta));
  state.water[d] = n;
  const credited = state.waterCredited[d] || 0;
  if (delta > 0 && n > credited && n <= WATER_GOAL) {
    state.waterCredited[d] = n;
    const goal = n === WATER_GOAL;
    if (goal) state.counters.waterDays = (state.counters.waterDays || 0) + 1;
    gain(2 + (goal ? 10 : 0), null, `💧 Verre d'eau ${n}/${WATER_GOAL}${goal ? ' · objectif atteint +10' : ''}`, { kind: goal ? 'water-goal' : 'water' });
  } else save();
  render();
}
const sleepToday = () => (state.sleep || {})[dayKey()];
function logSleep(h) {
  h = Math.round(Math.max(0, Math.min(16, h)) * 2) / 2;
  state.sleep = state.sleep || {};
  const first = sleepToday() === undefined;
  state.sleep[dayKey()] = h;
  if (first) {
    state.counters.sleepLogs = (state.counters.sleepLogs || 0) + 1;
    const good = h >= 7 && h <= 9;
    gain(good ? 10 : 5, null, `😴 Nuit de ${String(h).replace('.', ',')} h${good ? ' (idéal !)' : ''}`, { kind: 'sleep' });
  } else { save(); toast('Sommeil corrigé', `${h} h`); }
  render();
}
function logWeight(kg, waist) {
  kg = Math.round(kg * 10) / 10;
  if (!(kg >= 30 && kg <= 250)) { toast('Poids invalide'); return; }
  waist = waist >= 40 && waist <= 200 ? Math.round(waist) : undefined;
  state.weights = (state.weights || []).filter(w => w.d !== dayKey());
  const first = state.weights.length === 0 || state.weights[state.weights.length - 1].d !== dayKey();
  state.weights.push({ d: dayKey(), kg, ...(waist ? { waist } : {}) });
  state.weights.sort((a, b) => a.d.localeCompare(b.d));
  state.profile.body = { pains: [], ...body(), weight: Math.round(kg) };
  if (!state.weighedOn || state.weighedOn !== dayKey()) {
    state.weighedOn = dayKey();
    gain(5, null, `⚖️ Pesée : ${String(kg).replace('.', ',')} kg${waist ? ` · tour de taille ${waist} cm` : ''}`, { kind: 'weigh' });
  } else { save(); toast('Pesée mise à jour', `${kg} kg`); }
  render();
}
// Petite courbe SVG des 30 dernières mesures
function sparkline(points, color) {
  if (points.length < 2) return '<p class="muted small">La courbe apparaîtra dès ta 2e mesure.</p>';
  const W = 320, H = 90, pad = 8;
  const vals = points.map(p => p.v);
  const min = Math.min(...vals), max = Math.max(...vals), span = max - min || 1;
  const xy = points.map((p, i) => [pad + i * (W - 2 * pad) / (points.length - 1), H - pad - (p.v - min) / span * (H - 2 * pad)]);
  const d = xy.map(([x, y], i) => `${i ? 'L' : 'M'}${x.toFixed(1)},${y.toFixed(1)}`).join(' ');
  const last = xy[xy.length - 1];
  return `<svg viewBox="0 0 ${W} ${H}" class="spark" role="img" aria-label="Évolution"><path d="${d}" fill="none" stroke="${color}" stroke-width="2.5" stroke-linejoin="round" stroke-linecap="round"/><circle cx="${last[0]}" cy="${last[1]}" r="4" fill="${color}"/></svg>
    <div class="row-between muted small"><span>${points[0].label}</span><span>min ${String(min).replace('.', ',')} · max ${String(max).replace('.', ',')}</span><span>${points[points.length - 1].label}</span></div>`;
}
const shortDate = d => new Date(d + 'T12:00:00').toLocaleDateString('fr', { day: 'numeric', month: 'short' });

function wellnessCard() {
  const w = waterToday(), sl = sleepToday();
  return `<section class="card">
      <h2>🌿 Bien-être du jour</h2>
      <div class="stat-row"><span>💧 Eau : <strong>${w}/${WATER_GOAL}</strong> verres</span>
        <span class="row" style="margin:0"><button class="btn small ghost" data-action="water" data-v="-1" aria-label="Retirer un verre">−</button><button class="btn small primary" data-action="water" data-v="1">+ 1 verre</button></span></div>
      ${bar(Math.min(100, w / WATER_GOAL * 100), '#74c0fc')}
      <div class="stat-row" style="margin-top:12px"><span>😴 Sommeil cette nuit${sl !== undefined ? ` : <strong>${String(sl).replace('.', ',')} h</strong>` : ''}</span></div>
      <div class="row" style="margin-top:6px">${[6, 7, 8, 9].map(h => `<button class="btn small ${sl === h ? 'primary' : ''}" data-action="sleep" data-v="${h}">${h} h</button>`).join('')}<input id="sleep-input" type="number" inputmode="decimal" step="0.5" min="0" max="16" placeholder="Autre" style="width:80px"><button class="btn small" data-action="sleep-custom">OK</button></div>
      <p class="muted small">2 XP par verre (objectif ${WATER_GOAL} : +10), 10 XP pour une nuit de 7 à 9 h (5 XP sinon).</p>
    </section>`;
}

function weightCard() {
  const ws = (state.weights || []).slice(-30);
  const last = ws[ws.length - 1], first = ws[0];
  const delta = last && first && ws.length > 1 ? Math.round((last.kg - first.kg) * 10) / 10 : null;
  const waists = ws.filter(w => w.waist);
  return `<section class="card">
      <div class="row-between"><h2>📈 Suivi du corps</h2>${last ? `<span class="tag">${String(last.kg).replace('.', ',')} kg${delta !== null ? ` (${delta > 0 ? '+' : ''}${String(delta).replace('.', ',')})` : ''}</span>` : ''}</div>
      ${sparkline(ws.map(w => ({ v: w.kg, label: shortDate(w.d) })), 'var(--accent2)')}
      ${waists.length > 1 ? `<p class="small" style="margin:10px 0 0">Tour de taille</p>${sparkline(waists.map(w => ({ v: w.waist, label: shortDate(w.d) })), 'var(--accent)')}` : ''}
      <div class="row" style="margin-top:10px">
        <input id="weigh-kg" type="number" inputmode="decimal" step="0.1" min="30" max="250" placeholder="Poids (kg)" style="width:110px" value="${last ? last.kg : (body().weight || '')}">
        <input id="weigh-waist" type="number" inputmode="numeric" min="40" max="200" placeholder="Taille (cm)" style="width:110px">
        <button class="btn primary" data-action="weigh">Enregistrer</button>
      </div>
      <p class="muted small">Une pesée par semaine suffit, à la même heure. +5 XP par pesée. Le tour de taille est facultatif.</p>
    </section>`;
}

function logMinutes(min) {
  min = Math.max(1, Math.min(600, Math.round(min)));
  state.counters.cultureMinutes += min;
  gain(Math.round(min), 'savoir', `Lecture / visionnage : ${min} min`, { kind: 'minutes', amount: min });
  render();
}

// ---------- Notifications & rappels ----------
async function swReg() {
  if (!('serviceWorker' in navigator)) return null;
  try { return await navigator.serviceWorker.ready; } catch { return null; }
}

async function notify(title, body) {
  if (!('Notification' in window) || Notification.permission !== 'granted') return;
  const reg = await swReg();
  const opts = { body, icon: 'icons/icon-192.png', badge: 'icons/icon-192.png', tag: 'defi', renotify: true, vibrate: [100, 50, 100] };
  if (reg) reg.showNotification(title, opts); else new Notification(title, opts);
}

async function enableNotifications() {
  if (!('Notification' in window)) { toast('Notifications non disponibles', 'Sur iPhone, installe d\'abord l\'appli sur l\'écran d\'accueil.'); return; }
  const p = await Notification.requestPermission();
  state.settings.notifications = p === 'granted';
  save();
  if (p === 'granted') {
    const ok = await setupPush();
    if (ok) toast('Notifications activées 🎉', 'Tes rappels arriveront même appli fermée.');
    else { notify('Notifications activées 🎉', 'Tu recevras tes défis aux heures choisies.'); registerPeriodic(); }
  } else toast('Notifications refusées', 'Tu peux les réactiver dans les réglages du navigateur.');
  render();
}

async function registerPeriodic() {
  const reg = await swReg();
  if (!reg || !('periodicSync' in reg)) return;
  try {
    const st = await navigator.permissions.query({ name: 'periodic-background-sync' });
    if (st.state === 'granted') await reg.periodicSync.register('defi-du-jour', { minInterval: 6 * 60 * 60 * 1000 });
  } catch {}
}

function nextChallengeText() {
  ensureDaily();
  const c = state.daily.challenges.find(x => !x.done);
  if (!c) return 'Tous tes défis sont validés aujourd\'hui. Une séance libre pour le bonus ?';
  const ex = EXERCISES.find(e => e.id === c.exo);
  return `${ex.icon} ${ex.name} : ${c.amount} ${ex.unit} → +${c.xp} XP`;
}

function allDoneToday() {
  return state.daily.date === dayKey() && state.daily.challenges.length > 0 && state.daily.challenges.every(c => c.done);
}

function reminderTick() {
  if (!state.settings.notifications || !state.profile) return;
  if (allDoneToday()) return; // défis du jour terminés : pas de rappel
  if (pushSub) return; // le serveur s'en charge
  const now = new Date();
  const hm = `${pad(now.getHours())}:${pad(now.getMinutes())}`;
  const today = dayKey();
  for (const r of state.settings.reminders) {
    const key = today + ' ' + r;
    if (hm === r && !state.settings.lastFired[key]) {
      state.settings.lastFired = { [key]: true };
      save();
      notify('⚔️ Un défi t\'attend !', nextChallengeText());
    }
  }
}

function googleCalendarLink(time) {
  const [h, m] = time.split(':');
  const d = new Date(); d.setDate(d.getDate() + 1);
  const start = `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}T${h}${m}00`;
  const endDate = new Date(d); endDate.setHours(+h, +m + 10);
  const end = `${endDate.getFullYear()}${pad(endDate.getMonth() + 1)}${pad(endDate.getDate())}T${pad(endDate.getHours())}${pad(endDate.getMinutes())}00`;
  const params = new URLSearchParams({
    action: 'TEMPLATE',
    text: '⚔️ Défi Remise en forme',
    details: `Ouvre l'appli pour voir ton défi du moment : ${location.origin + location.pathname}`,
    dates: `${start}/${end}`,
    recur: 'RRULE:FREQ=DAILY',
  });
  return 'https://calendar.google.com/calendar/render?' + params.toString();
}

function downloadICS() {
  const d = new Date(); d.setDate(d.getDate() + 1);
  const date = `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}`;
  const url = location.origin + location.pathname;
  const events = state.settings.reminders.map((r, i) => {
    const [h, m] = r.split(':');
    return [
      'BEGIN:VEVENT',
      `UID:remise-en-forme-${i}-${r.replace(':', '')}@local`,
      `DTSTAMP:${date}T000000`,
      `DTSTART:${date}T${h}${m}00`,
      'DURATION:PT10M',
      'RRULE:FREQ=DAILY',
      'SUMMARY:⚔️ Défi Remise en forme',
      `DESCRIPTION:Ouvre l'appli pour voir ton défi du moment : ${url}`,
      `URL:${url}`,
      'BEGIN:VALARM', 'ACTION:DISPLAY', 'DESCRIPTION:Un défi t\'attend !', 'TRIGGER:PT0M', 'END:VALARM',
      'END:VEVENT',
    ].join('\r\n');
  });
  const ics = ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//Remise en forme//FR', 'CALSCALE:GREGORIAN', ...events, 'END:VCALENDAR'].join('\r\n');
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([ics], { type: 'text/calendar' }));
  a.download = 'rappels-remise-en-forme.ics';
  a.click();
}

// ---------- Sauvegarde ----------
function exportData() {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([JSON.stringify(state, null, 2)], { type: 'application/json' }));
  a.download = `remise-en-forme-sauvegarde-${dayKey()}.json`;
  a.click();
}
function importData(file) {
  const r = new FileReader();
  r.onload = () => {
    try {
      const s = JSON.parse(r.result);
      if (typeof s.xp !== 'number') throw new Error();
      localStorage.setItem(KEY, JSON.stringify(s));
      state = load();
      toast('Sauvegarde restaurée', `Niveau ${levelInfo().lvl}`);
      render();
    } catch { toast('Fichier invalide', 'Choisis un fichier de sauvegarde exporté par l\'appli.'); }
  };
  r.readAsText(file);
}

// ---------- Interface ----------
let tab = 'hero';
let cultureFilter = '';
let onboardStep = 0;
let draft = { name: '', level: 0, interests: [], formats: ['livre', 'doc', 'film'], reminders: ['08:00', '12:30', '18:30'], body: { pains: [] }, equipment: {} };

// Champs « Mon corps », partagés entre le questionnaire et les réglages
const BODY_FIELDS = [
  { key: 'age', label: 'Âge', unit: 'ans', min: 10, max: 100 },
  { key: 'height', label: 'Taille', unit: 'cm', min: 120, max: 230 },
  { key: 'weight', label: 'Poids', unit: 'kg', min: 30, max: 250 },
];
const bodyInputs = (b, prefix) => `<div class="body-grid">${BODY_FIELDS.map(f => `<label class="field">${f.label} (${f.unit})<input type="number" inputmode="numeric" id="${prefix}-${f.key}" min="${f.min}" max="${f.max}" value="${b[f.key] ?? ''}" placeholder="—"></label>`).join('')}</div>`;
const painChips = (pains, action) => `<div class="chips"><button class="chip ${!pains.length ? 'on' : ''}" data-action="${action}" data-v="">👍 Aucune</button>${PAIN_ZONES.map(z => `<button class="chip ${pains.includes(z.id) ? 'on' : ''}" data-action="${action}" data-v="${z.id}">${z.icon} ${z.label}</button>`).join('')}</div>`;
const equipChips = (eqs, action, prefix) => `<div class="chips"><button class="chip ${!Object.keys(eqs).length ? 'on' : ''}" data-action="${action}" data-v="">🙌 Aucun (poids du corps)</button>${EQUIPMENT.map(e => `<button class="chip ${eqs[e.id] ? 'on' : ''}" data-action="${action}" data-v="${e.id}">${e.icon} ${e.label}</button>`).join('')}</div>
  ${EQUIPMENT.filter(e => e.weighted && eqs[e.id]).map(e => `<label class="field inline">${e.icon} Poids de ${e.id === 'halteres' ? 'chaque haltère' : 'ta kettlebell'} (kg)<input type="number" inputmode="decimal" step="0.5" min="0.5" max="60" id="${prefix}-kg-${e.id}" value="${typeof eqs[e.id] === 'number' ? eqs[e.id] : ''}" placeholder="kg"></label>`).join('')}`;
function readEquipKg(prefix, eqs) {
  for (const e of EQUIPMENT.filter(e => e.weighted && eqs[e.id])) {
    const el = $(`#${prefix}-kg-${e.id}`);
    if (!el) continue;
    const kg = Math.round(+el.value * 2) / 2;
    eqs[e.id] = kg >= 0.5 && kg <= 60 ? kg : true;
  }
  return eqs;
}
function toggleEquip(eqs, id, fit) {
  if (!id) return {};
  if (eqs[id]) { const { [id]: _, ...rest } = eqs; return rest; }
  const eq = EQUIPMENT.find(e => e.id === id);
  return { ...eqs, [id]: eq.weighted ? eq.ref[fit] : true };
}

function readBody(prefix, target) {
  for (const f of BODY_FIELDS) {
    const el = $(`#${prefix}-${f.key}`);
    if (!el) continue;
    const n = Math.round(+el.value);
    if (el.value === '') delete target[f.key];
    else if (n >= f.min && n <= f.max) target[f.key] = n;
  }
  if (target.weight && !target.kcalGoal) target.kcalGoal = 500;
  return target;
}

function toast(title, body = '', variant = '') {
  const el = document.createElement('div');
  el.className = 'toast ' + variant;
  el.innerHTML = `<strong>${esc(title)}</strong>${body ? `<span>${esc(body)}</span>` : ''}`;
  const box = $('#toasts');
  box.appendChild(el);
  while (box.children.length > 3) box.firstChild.remove();
  setTimeout(() => el.classList.add('out'), 3200);
  setTimeout(() => el.remove(), 3700);
}

function levelUp(lvl) {
  const el = document.createElement('div');
  el.className = 'levelup';
  el.innerHTML = `<div class="levelup-card"><div class="burst">⬆️</div><h2>Niveau ${lvl} !</h2><p>Tu es désormais <strong>${titleFor(lvl)}</strong>.</p><p class="muted">Tes défis deviennent un peu plus costauds.</p><button class="btn primary">Continuer</button></div>`;
  el.querySelector('button').onclick = () => el.remove();
  document.body.appendChild(el);
  notify(`⬆️ Niveau ${lvl} atteint !`, `Tu es désormais ${titleFor(lvl)}.`);
}

function bar(pct, color = 'var(--accent)') {
  return `<div class="bar"><div class="bar-fill" style="width:${pct.toFixed(1)}%;background:${color}"></div></div>`;
}

function viewOnboarding() {
  const steps = [
    () => `
      <div class="onb-hero">⚔️</div>
      <h1>Bienvenue, aventurier</h1>
      <p class="lead">Chaque pompe, chaque page lue et chaque documentaire regardé te rapporte de l'expérience. Monte en niveau, débloque des succès et retrouve la forme.</p>
      <label class="field">Comment veux-tu qu'on t'appelle ?
        <input id="onb-name" maxlength="24" placeholder="Ton pseudo de héros" value="${esc(draft.name)}" autocomplete="nickname">
      </label>
      <button class="btn primary block" data-action="onb-next">Commencer</button>`,
    () => `
      <h2>Ta forme actuelle</h2>
      <p class="muted">Sois honnête : les défis s'adaptent et augmentent avec ton niveau.</p>
      ${['Je reprends de zéro (ou presque)', 'Je bouge un peu de temps en temps', 'Je suis déjà en assez bonne forme'].map((l, i) => `
        <button class="choice ${draft.level === i ? 'on' : ''}" data-action="onb-level" data-v="${i}">
          <span class="choice-icon">${['🌱', '🌿', '🌳'][i]}</span><span>${l}<small>${['Ex. : 8 pompes, 15 squats', 'Ex. : 15 pompes, 25 squats', 'Ex. : 25 pompes, 40 squats'][i]}</small></span>
        </button>`).join('')}
      <button class="btn primary block" data-action="onb-next">Suivant</button>`,
    () => `
      <h2>Ton corps</h2>
      <p class="muted">Facultatif, mais ça permet d'adapter les exercices et d'estimer les calories brûlées.</p>
      ${bodyInputs(draft.body, 'onb')}
      <h3>As-tu des douleurs ?</h3>
      <p class="muted small">Les exercices qui sollicitent ces zones seront écartés de tes défis.</p>
      ${painChips(draft.body.pains, 'onb-pain')}
      <h3>Ton matériel</h3>
      <p class="muted small">Coche ce que tu as : des exercices avec ce matériel s'ajouteront à tes défis.</p>
      ${equipChips(draft.equipment, 'onb-eq', 'onb')}
      <button class="btn primary block" data-action="onb-next">Suivant</button>`,
    () => `
      <h2>Tes centres d'intérêt</h2>
      <p class="muted">Choisis-en au moins trois pour des suggestions de livres, films et documentaires à ton goût.</p>
      <div class="chips">${INTERESTS.map(i => `<button class="chip ${draft.interests.includes(i.id) ? 'on' : ''}" data-action="onb-int" data-v="${i.id}">${i.icon} ${i.label}</button>`).join('')}</div>
      <h3>Ce que tu préfères</h3>
      <div class="chips">${FORMATS.map(f => `<button class="chip ${draft.formats.includes(f.id) ? 'on' : ''}" data-action="onb-fmt" data-v="${f.id}">${f.icon} ${f.label}</button>`).join('')}</div>
      <button class="btn primary block" data-action="onb-next" ${draft.interests.length < 3 ? 'disabled' : ''}>Suivant (${draft.interests.length}/3 min.)</button>`,
    () => `
      <h2>Tes rappels de défis</h2>
      <p class="muted">À quelles heures veux-tu qu'on te lance un défi ? Tu pourras les changer plus tard.</p>
      ${draft.reminders.map((r, i) => `<label class="field inline">Rappel ${i + 1}<input type="time" data-reminder="${i}" value="${r}"></label>`).join('')}
      <button class="btn primary block" data-action="onb-finish">Créer mon héros</button>`,
  ];
  return `<div class="onb"><div class="dots">${steps.map((_, i) => `<span class="${i <= onboardStep ? 'on' : ''}"></span>`).join('')}</div>${steps[onboardStep]()}</div>`;
}

function viewHero() {
  const li = levelInfo();
  const p = state.profile;
  const maxStat = Math.max(100, ...Object.values(state.stats));
  ensureDaily();
  const doneToday = state.daily.challenges.filter(c => c.done).length;
  return `
    <section class="card hero-card">
      <div class="avatar">${['🌱', '🛡️', '⚔️', '👑'][Math.min(3, Math.floor(li.lvl / 6))]}</div>
      <div class="hero-info">
        <h1>${esc(p.name)}</h1>
        <div class="title">Niveau ${li.lvl} · ${titleFor(li.lvl)}</div>
        ${bar(li.pct)}
        <div class="muted small">${li.into} / ${li.need} XP pour le niveau ${li.lvl + 1} · ${state.xp} XP au total</div>
      </div>
    </section>
    <section class="grid3">
      <div class="card stat-mini"><div class="big">🔥 ${currentStreak()}</div><div class="muted small">jours d'affilée</div></div>
      <div class="card stat-mini"><div class="big">${doneToday}/3</div><div class="muted small">défis du jour</div></div>
      <div class="card stat-mini"><div class="big">🏆 ${state.achievements.length}</div><div class="muted small">succès</div></div>
    </section>
    <section class="card">
      <h2>Caractéristiques</h2>
      ${Object.entries(STATS).map(([k, s]) => `
        <div class="stat-row"><span>${s.icon} ${s.name}</span><span class="muted">${state.stats[k]}</span></div>
        ${bar((state.stats[k] / maxStat) * 100, s.color)}`).join('')}
    </section>
    ${streakCard()}
    ${wellnessCard()}
    ${kcalCard()}
    ${weightCard()}
    ${body().weight ? '' : `<section class="card notice"><p>🧍 Complète la section « Mon corps » (âge, taille, poids, douleurs) pour des exercices adaptés et le suivi des calories. Ta progression est conservée.</p><button class="btn primary" data-action="tab" data-v="reglages">Compléter mon profil</button></section>`}
    <section class="card cta" data-action="tab" data-v="defis">
      <div><h2>Prochain défi</h2><p>${esc(nextChallengeText())}</p></div><span class="chev">›</span>
    </section>
    ${state.settings.notifications ? '' : `<section class="card notice"><p>🔔 Active les notifications pour recevoir tes défis dans la journée.</p><button class="btn primary" data-action="tab" data-v="reglages">Configurer les rappels</button></section>`}
    <section class="card">
      <h2>Journal</h2>
      ${state.log.length ? `<ul class="log">${state.log.slice(0, 8).map(l => `<li><span>${esc(l.label)}</span><span class="xp">+${l.xp}</span></li>`).join('')}</ul>` : '<p class="muted">Ton aventure commence ici. Valide ton premier défi !</p>'}
    </section>`;
}

function streakCard() {
  const n = currentStreak(), next = nextStreakBonus(n);
  if (!next) return '';
  return `<section class="card"><div class="row-between"><h2>🔥 Série : ${n} jour${n > 1 ? 's' : ''}</h2><span class="tag xp">+${next.xp} XP</span></div>
    ${bar(Math.min(100, n / next.days * 100), 'var(--accent2)')}
    <div class="muted small">Encore ${next.days - n} jour${next.days - n > 1 ? 's' : ''} pour le bonus de ${next.days} jours. Une action par jour suffit (défi, pas, lecture…).</div></section>`;
}

function kcalCard() {
  const goal = body().kcalGoal;
  if (!body().weight || !goal) return '';
  const k = weekKcal();
  const done = k >= goal;
  return `<section class="card">
      <div class="row-between"><h2>🔥 Calories de la semaine</h2><span class="tag xp">${done ? '✅' : `+${KCAL_XP} XP`}</span></div>
      ${bar(Math.min(100, (k / goal) * 100), done ? 'var(--gold)' : 'var(--accent2)')}
      <div class="muted small">≈ ${k} / ${goal} kcal · la marche, le vélo et la course (en séance libre) comptent beaucoup</div>
    </section>`;
}

function viewDefis() {
  ensureDaily();
  const pains = (body().pains || []).map(z => PAIN_ZONES.find(p => p.id === z)?.label.toLowerCase()).filter(Boolean);
  const all = state.daily.challenges.every(c => c.done);
  return `
    <h1 class="page-title">Défis du jour</h1>
    <p class="muted">Valide les 3 défis pour un bonus de <strong>+50 XP</strong>. Ils changent chaque jour et grandissent avec ton niveau. Un exercice ne te convient pas ? Touche « 🔄 Changer ».</p>
    ${pains.length ? `<p class="muted small">🩹 Défis adaptés à tes douleurs (${pains.join(', ')}). Si une douleur persiste ou s'aggrave, demande l'avis d'un médecin ou d'un kiné.</p>` : ''}
    ${kcalCard()}
    ${state.daily.challenges.map((c, i) => {
      const ex = EXERCISES.find(e => e.id === c.exo);
      const kcal = kcalFor(ex, c.amount);
      return `
      <article class="card challenge ${c.done ? 'done' : ''}">
        <div class="ch-icon">${ex.icon}</div>
        <div class="ch-body">
          <h3>${ex.name}</h3>
          <div class="ch-amount">${c.amount} <small>${ex.unit}</small></div>
          <p class="muted small">${esc(ex.tip)}</p>
          <div class="tags"><span class="tag" style="--c:${STATS[ex.stat].color}">${STATS[ex.stat].icon} ${STATS[ex.stat].name}</span><span class="tag xp">+${c.xp} XP</span>${kcal ? `<span class="tag">🔥 ≈ ${kcal} kcal</span>` : ''}${ex.equip ? `<span class="tag">${equipLabel(ex)}</span>` : ''}</div>
        </div>
        ${c.done ? '<div class="check">✓</div>' : `<div class="ch-actions"><button class="btn primary" data-action="complete" data-v="${i}">Fait !</button><button class="btn small ghost" data-action="swap" data-v="${i}" title="Remplacer par un autre exercice">🔄 Changer</button>${ex.equip ? `<button class="btn small ghost" data-action="swap-gear" data-v="${i}">Pas ce matériel</button>` : ''}</div>`}
      </article>`;
    }).join('')}
    ${all ? '<div class="card notice gold"><p>🎉 Journée complète ! Reviens demain pour de nouveaux défis, ou fais une séance libre.</p></div>' : ''}
    ${stepsCard()}
    <section class="card">
      <h2>Séance libre</h2>
      <p class="muted small">Tu as fait plus ? Note-le, tout effort compte.</p>
      <div class="row">
        <select id="free-exo">${EXERCISES.filter(hasEquip).map(e => `<option value="${e.id}">${e.icon} ${e.name} (${e.unit})</option>`).join('')}</select>
        <input id="free-amount" type="number" inputmode="numeric" min="1" placeholder="Qté">
        <button class="btn" data-action="free">Ajouter</button>
      </div>
    </section>
    <section class="card">
      <h2>Mes records</h2>
      ${Object.keys(state.counters.exo).length ? `<ul class="log">${Object.entries(state.counters.exo).sort((a, b) => b[1] - a[1]).map(([id, n]) => { const ex = EXERCISES.find(e => e.id === id); return ex ? `<li><span>${ex.icon} ${ex.name}</span><span class="muted">${n} ${ex.unit} au total</span></li>` : ''; }).join('')}</ul>` : '<p class="muted">Rien encore. À toi de jouer !</p>'}
    </section>`;
}

function workCard(item, mode) {
  const f = FORMATS.find(f => f.id === item.type);
  const tags = item.tags.map(t => INTERESTS.find(i => i.id === t)).filter(Boolean);
  const actions = mode === 'suggest'
    ? `<button class="btn small" data-action="work" data-v="${item.id}" data-s="todo">+ Ma liste</button><button class="btn small primary" data-action="work" data-v="${item.id}" data-s="done">Déjà fait ✓</button><button class="btn small ghost" data-action="work" data-v="${item.id}" data-s="hide" title="Pas pour moi, propose-moi autre chose">🔄 Changer</button>`
    : mode === 'todo'
      ? `<button class="btn small primary" data-action="work" data-v="${item.id}" data-s="done">Terminé ! +${f.xp} XP</button><button class="btn small ghost" data-action="work" data-v="${item.id}" data-s="remove">Retirer</button>`
      : '';
  return `
    <article class="card work">
      <div class="work-type">${f.icon}</div>
      <div class="work-body">
        <h3>${esc(item.title)}</h3>
        <div class="muted small">${esc(item.by)}</div>
        <p class="small">${esc(item.desc)}</p>
        <div class="tags">${tags.map(t => `<span class="tag">${t.icon} ${t.label}</span>`).join('')}<span class="tag xp">+${f.xp} XP</span></div>
        ${actions ? `<div class="actions">${actions}</div>` : ''}
      </div>
    </article>`;
}

function viewCulture() {
  const formats = state.profile.formats.length ? state.profile.formats : FORMATS.map(f => f.id);
  const todo = CATALOG.filter(i => state.library[i.id] === 'todo');
  const done = CATALOG.filter(i => state.library[i.id] === 'done');
  const sugg = dailySuggestions().filter(i => !cultureFilter || i.type === cultureFilter);
  return `
    <h1 class="page-title">Culture</h1>
    <section class="card">
      <h2>J'ai lu / regardé aujourd'hui</h2>
      <p class="muted small">1 minute = 1 XP de Savoir.</p>
      <div class="row">
        ${[15, 30, 60].map(m => `<button class="btn" data-action="minutes" data-v="${m}">${m} min</button>`).join('')}
        <input id="custom-min" type="number" inputmode="numeric" min="1" max="600" placeholder="Autre">
        <button class="btn" data-action="minutes-custom">OK</button>
      </div>
    </section>
    ${todo.length ? `<h2 class="section">📋 Ma liste (${todo.length})</h2>${todo.map(i => workCard(i, 'todo')).join('')}` : ''}
    <h2 class="section">✨ Suggestions du mois</h2>
    <div class="chips">
      <button class="chip ${!cultureFilter ? 'on' : ''}" data-action="cfilter" data-v="">Tout</button>
      ${FORMATS.map(f => `<button class="chip ${cultureFilter === f.id ? 'on' : ''}" data-action="cfilter" data-v="${f.id}">${f.icon} ${f.label}</button>`).join('')}
    </div>
    ${sugg.length ? sugg.map(i => workCard(i, 'suggest')).join('') : (suggestions(null).length ? '<p class="muted">C\'est tout pour ce mois-ci. De nouvelles suggestions t\'attendent le mois prochain !</p>' : '<p class="muted">Tu as fait le tour des suggestions pour ces centres d\'intérêt ! Ajoute-en d\'autres dans les réglages.</p>')}
    ${done.length ? `<h2 class="section">📓 Mon journal (${done.length})</h2><ul class="log card">${done.map(i => { const rv = (state.reviews || {})[i.id]; return `<li class="journal"><div class="row-between"><span>${FORMATS.find(f => f.id === i.type).icon} ${esc(i.title)}</span>${rv?.stars ? `<button class="stars-mini" data-action="review" data-v="${i.id}" aria-label="Modifier l'avis">${'★'.repeat(rv.stars)}${'☆'.repeat(5 - rv.stars)}</button>` : `<button class="btn small" data-action="review" data-v="${i.id}">Noter</button>`}</div>${rv?.note ? `<p class="muted small review-note">« ${esc(rv.note)} »</p>` : ''}</li>`; }).join('')}</ul>` : ''}`;
}

function viewQuetes() {
  ensureWeekly();
  const lvl = levelInfo().lvl;
  return `
    <h1 class="page-title">Quêtes & succès</h1>
    <h2 class="section">📜 Quêtes de la semaine</h2>
    <p class="muted small">Nouvelles quêtes chaque lundi. +200 XP chacune.</p>
    ${state.weekly.quests.map(q => {
      const prog = Math.min(q.target, questProgress(q));
      const shown = q.unit === 's' ? `${Math.floor(prog / 60)}/${q.target / 60} min` : `${prog}/${q.target}`;
      return `<article class="card quest ${q.done ? 'done' : ''}"><div class="row-between"><h3>${q.done ? '✅ ' : ''}${esc(q.label)}</h3><span class="tag xp">+${q.xp} XP</span></div>${bar((prog / q.target) * 100, q.done ? 'var(--gold)' : 'var(--accent)')}<div class="muted small">${shown}</div></article>`;
    }).join('')}
    <h2 class="section">🗓️ Quêtes du mois</h2>
    <p class="muted small">Nouvelles quêtes le 1er du mois. +500 XP chacune.</p>
    ${(ensureMonthly(), state.monthly.quests).map(q => {
      const prog = Math.min(q.target, questProgress(q, monthStart()));
      return `<article class="card quest ${q.done ? 'done' : ''}"><div class="row-between"><h3>${q.done ? '✅ ' : ''}${esc(q.label)}</h3><span class="tag xp">+${q.xp} XP</span></div>${bar((prog / q.target) * 100, q.done ? 'var(--gold)' : 'var(--accent)')}<div class="muted small">${prog.toLocaleString('fr')}/${q.target.toLocaleString('fr')}</div></article>`;
    }).join('')}
    <h2 class="section">🎯 Prochains paliers</h2>
    <div class="card">
      ${TITLES.filter(t => t.level > lvl).slice(0, 3).map(t => `<div class="stat-row"><span>Niveau ${t.level} : <strong>${t.title}</strong></span><span class="muted small">encore ${xpToReach(t.level) - state.xp} XP</span></div>`).join('') || '<p>Tu as atteint le rang ultime. Légendaire !</p>'}
    </div>
    <h2 class="section">🏆 Succès (${state.achievements.length}/${ACHIEVEMENTS.length})</h2>
    <div class="badges">
      ${ACHIEVEMENTS.map(a => { const on = state.achievements.includes(a.id); return `<div class="badge ${on ? 'on' : ''}"><div class="badge-icon">${on ? a.icon : '🔒'}</div><strong>${a.name}</strong><span>${a.desc}</span></div>`; }).join('')}
    </div>`;
}

function viewReglages() {
  const perm = 'Notification' in window ? Notification.permission : 'unsupported';
  const standalone = matchMedia('(display-mode: standalone)').matches || navigator.standalone;
  return `
    <h1 class="page-title">Réglages</h1>
    ${standalone ? '' : `<section class="card notice">
      <h2>📲 Installer l'appli</h2>
      <p class="small"><strong>Android (Chrome)</strong> : menu ⋮ puis « Ajouter à l'écran d'accueil » ou « Installer l'application ».<br>
      <strong>iPhone (Safari)</strong> : bouton Partager ⬆️ puis « Sur l'écran d'accueil ». Nécessaire pour les notifications sur iPhone.</p>
      ${deferredInstall ? '<button class="btn primary" data-action="install">Installer maintenant</button>' : ''}
    </section>`}
    <section class="card">
      <h2>🔔 Rappels de défis</h2>
      ${state.settings.reminders.map((r, i) => `<div class="row"><input type="time" data-setreminder="${i}" value="${r}"><button class="btn ghost small" data-action="del-reminder" data-v="${i}">Supprimer</button><a class="btn small" target="_blank" rel="noopener" href="${googleCalendarLink(r)}">+ Google Agenda</a></div>`).join('')}
      ${state.settings.reminders.length < 6 ? '<button class="btn small" data-action="add-reminder">+ Ajouter un rappel</button>' : ''}
      <hr>
      <p class="small">Notifications de l'appli : <strong>${perm === 'granted' && state.settings.notifications ? (state.settings.push ? 'activées ✅ (même appli fermée)' : 'activées ✅') : perm === 'denied' ? 'bloquées dans le navigateur' : perm === 'unsupported' ? 'non disponibles ici' : 'désactivées'}</strong></p>
      ${perm !== 'granted' || !state.settings.notifications ? '<button class="btn primary" data-action="notif">Activer les notifications</button>' : '<button class="btn small" data-action="test-notif">Tester une notification</button>'}
      <p class="muted small">Les rappels arrivent à l'heure choisie, même appli fermée, sauf si tes 3 défis du jour sont déjà validés. Tu peux aussi les mettre dans ton agenda, mais ceux-là sonnent même si tes défis sont faits : bouton « + Google Agenda » sur chaque rappel, ou <a href="#" data-action="ics">télécharge le fichier agenda (.ics)</a>.</p>
    </section>
    <section class="card" id="mon-corps">
      <h2>🧍 Mon corps</h2>
      <p class="muted small">Sert à adapter tes défis et à estimer les calories. Ces infos restent sur ton téléphone.</p>
      ${bodyInputs(body(), 'set')}
      ${bmi() ? `<p class="muted small">IMC ≈ ${bmi().toFixed(1)}${avoidImpact() ? ' · exercices sautés remplacés par des versions sans impact' : ''}</p>` : ''}
      <p class="small">Douleurs (les exercices qui sollicitent ces zones sont écartés)</p>
      ${painChips(body().pains || [], 'set-pain')}
      <label class="field">Objectif de pas par jour<input type="number" inputmode="numeric" id="set-stepgoal" min="1000" max="50000" step="500" value="${stepGoal()}"></label>
      <label class="field">Objectif de calories par semaine (kcal)<input type="number" inputmode="numeric" id="set-kcal" min="50" max="10000" step="50" value="${body().kcalGoal ?? ''}" placeholder="ex. 500" ${body().weight ? '' : 'disabled'}></label>
      <p class="muted small">${body().weight ? `Atteins-le pour gagner +${KCAL_XP} XP. Estimations indicatives : les défis au poids du corps brûlent peu, la marche, le vélo et la course beaucoup plus.` : 'Indique ton poids pour activer le suivi des calories.'}</p>
    </section>
    <section class="card">
      <h2>🏋️ Mon matériel</h2>
      <p class="muted small">Tes défis piochent aussi dans les exercices avec ce matériel. Le nombre de répétitions s'adapte au poids de tes charges.</p>
      ${equipChips(gear(), 'set-eq', 'set')}
    </section>
    <section class="card">
      <h2>🧭 Profil</h2>
      <label class="field">Pseudo<input id="set-name" maxlength="24" value="${esc(state.profile.name)}"></label>
      <p class="small">Forme de départ</p>
      <div class="chips">${['🌱 Débutant', '🌿 Intermédiaire', '🌳 Avancé'].map((l, i) => `<button class="chip ${state.profile.level === i ? 'on' : ''}" data-action="set-level" data-v="${i}">${l}</button>`).join('')}</div>
      <p class="small">Centres d'intérêt</p>
      <div class="chips">${INTERESTS.map(i => `<button class="chip ${state.profile.interests.includes(i.id) ? 'on' : ''}" data-action="set-int" data-v="${i.id}">${i.icon} ${i.label}</button>`).join('')}</div>
      <p class="small">Formats préférés</p>
      <div class="chips">${FORMATS.map(f => `<button class="chip ${state.profile.formats.includes(f.id) ? 'on' : ''}" data-action="set-fmt" data-v="${f.id}">${f.icon} ${f.label}</button>`).join('')}</div>
    </section>
    <section class="card">
      <h2>💾 Sauvegarde</h2>
      <p class="muted small">Ta progression est enregistrée sur cet appareil. Exporte-la de temps en temps pour ne rien perdre.</p>
      <div class="row">
        <button class="btn" data-action="export">Exporter</button>
        <label class="btn">Importer<input type="file" accept="application/json" id="import-file" hidden></label>
        <button class="btn danger" data-action="reset">Tout effacer</button>
      </div>
    </section>
    <p class="muted small center">Remise en forme · v1.4</p>`;
}

const TABS = [
  { id: 'hero', label: 'Héros', icon: '🛡️', view: viewHero },
  { id: 'defis', label: 'Défis', icon: '💪', view: viewDefis },
  { id: 'culture', label: 'Culture', icon: '📚', view: viewCulture },
  { id: 'quetes', label: 'Quêtes', icon: '📜', view: viewQuetes },
  { id: 'reglages', label: 'Réglages', icon: '⚙️', view: viewReglages },
];

function render() {
  const app = $('#app');
  if (!state.profile) {
    app.innerHTML = `<main class="view">${viewOnboarding()}</main>`;
    return;
  }
  const t = TABS.find(t => t.id === tab) || TABS[0];
  const scroll = window.scrollY;
  app.innerHTML = `
    <main class="view">${t.view()}</main>
    <nav class="tabbar">${TABS.map(x => `<button class="${x.id === tab ? 'on' : ''}" data-action="tab" data-v="${x.id}"><span>${x.icon}</span>${x.label}</button>`).join('')}</nav>`;
  window.scrollTo(0, scroll);
}

const toggle = (arr, v) => arr.includes(v) ? arr.filter(x => x !== v) : [...arr, v];

document.addEventListener('click', e => {
  const el = e.target.closest('[data-action]');
  if (!el) return;
  const { action, v } = el.dataset;
  switch (action) {
    case 'tab': tab = v; render(); window.scrollTo(0, 0); break;
    case 'onb-next':
      if (onboardStep === 0) { draft.name = $('#onb-name').value.trim() || 'Aventurier'; }
      if (onboardStep === 2) { readBody('onb', draft.body); readEquipKg('onb', draft.equipment); }
      onboardStep++; render(); break;
    case 'onb-level': draft.level = +v; render(); break;
    case 'onb-eq': readBody('onb', draft.body); readEquipKg('onb', draft.equipment); draft.equipment = toggleEquip(draft.equipment, v, draft.level); render(); break;
    case 'set-eq': state.profile.equipment = toggleEquip({ ...gear() }, v, fitness()); save(); refreshDaily(); render(); break;
    case 'onb-pain': readBody('onb', draft.body); readEquipKg('onb', draft.equipment); draft.body.pains = v ? toggle(draft.body.pains, v) : []; render(); break;
    case 'set-pain': {
      const b = state.profile.body = { pains: [], ...body() };
      b.pains = v ? toggle(b.pains || [], v) : [];
      save(); refreshDaily(); render(); break;
    }
    case 'onb-int': draft.interests = toggle(draft.interests, v); render(); break;
    case 'onb-fmt': draft.formats = toggle(draft.formats, v); render(); break;
    case 'onb-finish':
      state.profile = { name: draft.name, level: draft.level, interests: draft.interests, formats: draft.formats.length ? draft.formats : FORMATS.map(f => f.id), body: draft.body, equipment: draft.equipment };
      state.settings.reminders = [...new Set(draft.reminders)].sort();
      save(); ensureDaily(); ensureWeekly(); ensureMonthly(); tab = 'hero'; render();
      toast(`Bienvenue, ${draft.name} !`, 'Ton premier défi t\'attend dans l\'onglet Défis.');
      break;
    case 'complete': completeChallenge(+v); break;
    case 'swap': swapChallenge(+v, false); break;
    case 'swap-gear': swapChallenge(+v, true); break;
    case 'free': { const n = +$('#free-amount').value; if (n > 0) logFree($('#free-exo').value, n); else toast('Indique une quantité'); break; }
    case 'work': setWork(v, el.dataset.s); break;
    case 'cfilter': cultureFilter = v; render(); break;
    case 'minutes': logMinutes(+v); break;
    case 'water': addWater(+v); break;
    case 'sleep': logSleep(+v); break;
    case 'sleep-custom': { const n = +$('#sleep-input').value; if (n > 0) logSleep(n); else toast('Indique tes heures de sommeil'); break; }
    case 'weigh': logWeight(+$('#weigh-kg').value, +$('#weigh-waist').value); break;
    case 'review': openReview(v); break;
    case 'steps': { const el = $('#steps-input'); if (el.value !== '' && +el.value >= 0) logSteps(+el.value); else toast('Indique ton nombre de pas'); break; }
    case 'minutes-custom': { const n = +$('#custom-min').value; if (n > 0) logMinutes(n); else toast('Indique un nombre de minutes'); break; }
    case 'notif': enableNotifications(); break;
    case 'test-notif': testNotification(); break;
    case 'ics': e.preventDefault(); downloadICS(); break;
    case 'add-reminder': state.settings.reminders.push('20:00'); save(); render(); break;
    case 'del-reminder': state.settings.reminders.splice(+v, 1); save(); render(); break;
    case 'install': deferredInstall?.prompt(); deferredInstall = null; break;
    case 'set-level': state.profile.level = +v; save(); refreshDaily(); render(); break;
    case 'set-int': state.profile.interests = toggle(state.profile.interests, v); state.cultureDaily = { date: null, ids: [] }; save(); render(); break;
    case 'set-fmt': state.profile.formats = toggle(state.profile.formats, v); state.cultureDaily = { date: null, ids: [] }; save(); render(); break;
    case 'export': exportData(); break;
    case 'reset':
      if (confirm('Effacer toute ta progression ? Cette action est définitive.')) { localStorage.removeItem(KEY); state = freshState(); onboardStep = 0; render(); }
      break;
  }
});

document.addEventListener('change', e => {
  const t = e.target;
  if (t.dataset.reminder !== undefined) draft.reminders[+t.dataset.reminder] = t.value;
  if (t.dataset.setreminder !== undefined && t.value) { state.settings.reminders[+t.dataset.setreminder] = t.value; save(); }
  if (t.id === 'set-name') { state.profile.name = t.value.trim() || state.profile.name; save(); }
  if (['set-age', 'set-height', 'set-weight'].includes(t.id)) {
    state.profile.body = readBody('set', { pains: [], ...body() });
    save(); refreshDaily(); render();
  }
  if (t.id.startsWith('set-kg-')) {
    state.profile.equipment = readEquipKg('set', { ...gear() });
    save(); refreshDaily(); render();
  }
  if (t.id === 'set-stepgoal') {
    const n = Math.round(+t.value);
    if (n >= 1000 && n <= 50000) { state.profile.body = { pains: [], ...body(), stepGoal: n }; save(); render(); }
  }
  if (t.id === 'set-kcal') {
    const n = Math.round(+t.value);
    const b = state.profile.body = { pains: [], ...body() };
    if (t.value === '') delete b.kcalGoal; else if (n >= 50 && n <= 10000) b.kcalGoal = n;
    save(); render();
  }
  if (t.id === 'import-file' && t.files[0]) importData(t.files[0]);
});

document.addEventListener('keydown', e => {
  if (e.key === 'Enter' && e.target.id === 'steps-input') $('[data-action="steps"]').click();
  if (e.key === 'Enter' && e.target.id === 'onb-name') $('[data-action="onb-next"]').click();
});

// ---------- Installation & service worker ----------
let deferredInstall = null;
window.addEventListener('beforeinstallprompt', e => { e.preventDefault(); deferredInstall = e; if (tab === 'reglages') render(); });

if ('serviceWorker' in navigator) {
  navigator.serviceWorker.register('sw.js')
    .then(() => state.settings.notifications ? setupPush() : true)
    .then(ok => { if (!ok) registerPeriodic(); })
    .catch(() => {});
  navigator.serviceWorker.addEventListener('message', e => { if (e.data === 'open-defis') { tab = 'defis'; render(); } });
}
if (new URLSearchParams(location.search).get('tab')) tab = new URLSearchParams(location.search).get('tab');

// Nouveau jour pendant que l'appli est ouverte, et rappels
setInterval(() => {
  if (state.profile && state.daily.date !== dayKey()) { ensureDaily(); ensureWeekly(); ensureMonthly(); render(); }
  reminderTick();
}, 20000);
document.addEventListener('visibilitychange', () => { if (!document.hidden && state.profile) { ensureDaily(); ensureWeekly(); ensureMonthly(); render(); } });

if (state.profile) { ensureDaily(); ensureWeekly(); ensureMonthly(); }
render();
