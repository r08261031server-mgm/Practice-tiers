'use strict';
/**
 * 仮プレイヤー（ゴースト）
 *  - まだログインしていない実在のMCIDを、仮でランキングに載せる
 *  - データはスプレッドシートの「ghosts」シート（A:MCID / B:mace:HT2,sword:LT3 / C:uuid）
 *  - 本人がログインしたら removeFor(user) で自動的に消える
 *  - ゴーストはユーザーとしては存在しない（テスト・SP・ショップには関われない）。表示用に一覧へ足すだけ
 *  - 顔スキンは uuid から自動で表示される（画面側の処理）
 *  - 追加するとき「高Tier設定」をONにすると、Tierを3〜6個持ち、HT4が中心になる（下の HIGH で調整）
 */
const MOJANG = 'https://api.mojang.com/users/profiles/minecraft/';
const BULK = 'https://api.minecraftservices.com/minecraft/profile/lookup/bulk/byname';   // 10個まで一度に実在確認できる
const BULK_OLD = 'https://api.mojang.com/profiles/minecraft';                            // 上がだめな時の予備
const sleep = ms => new Promise(r => setTimeout(r, ms));
const norm = s => String(s || '').replace(/-/g, '').toLowerCase();
const pick = s => s[Math.floor(Math.random() * s.length)];
const shuffle = a => {
  const b = [...a];
  for (let i = b.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [b[i], b[j]] = [b[j], b[i]]; }
  return b;
};
// 重み付きで1つ選ぶ（w(item) が「出やすさ」）
const wpick = (items, w) => {
  let x = Math.random() * items.reduce((s, i) => s + w(i), 0);
  for (const i of items) { x -= w(i); if (x < 0) return i; }
  return items[items.length - 1];
};

// ★ ランダム振り分けの確率（数字を変えると調整できます）
const SEED = {
  decay: 0.6,         // Tierが1段上がるごとに、出る確率がこの倍になる（小さいほど上位が出にくい）
  htTwoPlus: 0.5,     // HT2以上は、さらにこの倍
  ztThreePlus: 0.02,  // ZT3以上は、さらにこの倍（ほぼ出ない）
  eventCounts: [30, 25, 20, 12, 8, 5],   // 1種目だけ・2種目・3種目…と持つ人の割合（個数を増やしたいなら右に数字を足す）
};
// ★ 「高Tier設定」ONのときの振り分け（数字は出やすさの比率。好きに変えてOK）
const HIGH = {
  counts: { 3: 45, 4: 30, 5: 17, 6: 8 },   // 持つTierの個数（3〜6個。上限は6）の割合
  // Tierごとの出やすさ。HT4が一番。HT4以上は出やすく、HT4より下（LT4・HT5・LT5）はまれ
  weights: { LT5: 1, HT5: 2, LT4: 5, HT4: 30, LT3: 22, HT3: 16, LT2: 10, HT2: 7, LT1: 4, HT1: 3, ZT3: 1.5, ZT2: 1, ZT1: 0.5 },
};
// tiers は弱い→強いの並び（/api/config の tiers と同じ）。各Tierの「出やすさ」を返す
function tierWeights(tiers) {
  const at = name => tiers.findIndex(t => t.toUpperCase() === name);
  const ht2 = at('HT2');
  let zt3 = at('ZT3');
  if (zt3 < 0) zt3 = tiers.findIndex(t => t[0].toUpperCase() === 'Z');   // ZT3という名前が無ければ、最初のZ系Tierから
  return tiers.map((_, i) => {
    let w = Math.pow(SEED.decay, i);
    if (ht2 >= 0 && i >= ht2) w *= SEED.htTwoPlus;
    if (zt3 >= 0 && i >= zt3) w *= SEED.ztThreePlus;
    return w;
  });
}

// MCIDが実在するか1人ずつ確認して、UUIDと正しい大文字小文字を取る（Node 18+）
async function lookup(mcid) {
  try {
    const r = await fetch(MOJANG + encodeURIComponent(mcid), { signal: AbortSignal.timeout(8000) });
    if (!r.ok) return null;
    const j = await r.json();
    return j && j.id ? { uuid: j.id, mcid: j.name } : null;
  } catch (e) { return null; }
}

// 最大10個の名前をまとめて確認 → 実在するものだけ返す。回数制限(429)のときは e.rate = true で投げる
async function lookupMany(names) {
  const post = async url => {
    const r = await fetch(url, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(names), signal: AbortSignal.timeout(10000),
    });
    if (r.status === 429) { const e = new Error('rate limited'); e.rate = true; throw e; }
    if (!r.ok) throw new Error('http ' + r.status);
    const j = await r.json();
    return Array.isArray(j) ? j.filter(x => x && x.id && x.name).map(x => ({ uuid: x.id, mcid: x.name })) : [];
  };
  try { return await post(BULK); }
  catch (e) { if (e.rate) throw e; return post(BULK_OLD); }
}

// 実在しそうな名前の候補をランダムに作る。「そこら辺にいる適当な名前」が中心で、数字だけ・数字まじり・
// キー連打風・覚えにくいランダム文字列を多めに混ぜる（凝った英単語の名前は少しだけ）。
// 探すときは大文字小文字は区別されず、見つかった人の本当の綴り（aaAaa や AAAAA など）がそのまま返ってくる
const V = 'aeiou', C = 'bcdfghjklmnprstvwxyz', LET = 'abcdefghijklmnopqrstuvwxyz', ALNUM = LET + '0123456789';
const KEYS = ['qwertyuiop', 'asdfghjkl', 'zxcvbnm', '1234567890'];
const WORDS = ['dark', 'fire', 'ice', 'pro', 'ninja', 'dragon', 'shadow', 'king', 'pvp', 'noob', 'cool', 'sword', 'legend',
  'blue', 'red', 'wolf', 'fox', 'tiger', 'storm', 'night', 'sky', 'moon', 'star', 'ghost', 'craft', 'miner', 'gamer', 'epic',
  'mega', 'ultra', 'zero', 'alpha', 'omega', 'mc', 'bed', 'wars', 'crystal', 'mace', 'axe', 'bow', 'arrow', 'hunter', 'blade',
  'flame', 'frost', 'thunder', 'rock', 'sand', 'cat', 'dog', 'bear', 'lion', 'panda', 'snow', 'rain', 'sun', 'x', 'yt', 'real'];
const rnd = k => Math.floor(Math.random() * k);
const between = (a, b) => a + rnd(b - a + 1);
const rs = (set, n) => Array.from({ length: n }, () => pick(set)).join('');            // set の中からn文字ランダムに
const digits = n => rs('0123456789', n);
const syl = n => Array.from({ length: n }, () => pick(C) + pick(V)).join('');
// ★ 名前の作り方と出やすさ（左の数字が出やすさ。変えると調整できます）
const NAME_KINDS = [
  [18, () => rs(ALNUM, between(4, 8))],                                       // 英数字ランダム（例: k3x9a）
  [14, () => digits(Math.random() < 0.7 ? between(3, 6) : between(7, 9))],    // 数字だけ（例: 48215）
  [12, () => rs(LET, between(4, 8))],                                         // 英字ランダム（例: qkzmt）
  [14, () => rs(LET, between(3, 6)) + digits(between(1, 6))],                 // 英字＋数字（例: kmt0420）
  [6, () => digits(between(1, 4)) + rs(LET, between(2, 5))],                  // 数字＋英字（例: 12abc）
  [8, () => syl(between(2, 3)) + digits(rnd(5))],                             // 読める名前＋数字（例: kami2009）
  [6, () => rs(ALNUM, between(2, 6)) + '_' + rs(ALNUM, between(1, 6))],       // _つき（例: ab_12）
  [8, () => { const k = pick(KEYS), s = rnd(k.length - 3); return k.slice(s, s + between(4, 8)) + (rnd(2) ? digits(between(1, 4)) : ''); }],   // キー連打風（例: asdfgh12）
  [3, () => pick(ALNUM).repeat(between(3, 7))],                               // 同じ文字の連続（例: aaaaa / 77777）
  [6, () => pick(WORDS) + digits(between(1, 4))],                             // 単語＋数字（例: wolf123）
  [5, () => rs(ALNUM, between(9, 14))],                                       // 長めのランダム
];
function randomName() {
  const n = wpick(NAME_KINDS, k => k[0])[1]().slice(0, 16);
  return /^\w{3,16}$/.test(n) ? n : syl(2);
}

/**
 * @param gasCall       async (body) => GASの返事。例: body = { action:'ghosts' } / { action:'batch', ops:[...] }（secretは中で付ける）
 * @param getCfg        () => { events:[{id,name}], tiers:[...], tierPoints:{...} }
 * @param getRegistered () => ログイン済みユーザーの配列 [{ id, mcid }, ...]
 * @param titleOf       (points, ratings) => 称号の文字列
 * @param onChange      () => 一覧が変わった時に呼ぶ（例: io.emit('players:changed')）
 */
function createGhosts({ gasCall, getCfg, getRegistered, titleOf = () => '', onChange = () => {} }) {
  console.log('[ghosts] 仮プレイヤー機能を読み込みました');
  let rows = [];                 // シート「ghosts」の写し: { mcid, ratings, uuid }
  const missed = new Set();      // 実在しなかった名前（毎分しつこく問い合わせない）
  let busy = false;              // 自動追加の最中は、シートからの読み直しを止める

  const parse = str => {         // "mace:HT2,sword:LT3" -> { mace:'HT2', sword:'LT3' }
    const cfg = getCfg(), ids = cfg.events.map(e => e.id), out = {};
    String(str || '').split(',').forEach(p => {
      const [e, t] = p.split(':').map(s => (s || '').trim());
      const T = cfg.tiers.find(x => x.toUpperCase() === (t || '').toUpperCase());
      if (ids.includes(e) && T) out[e] = T;
    });
    return out;
  };
  const stringify = r => Object.entries(r).map(([e, t]) => e + ':' + t).join(',');
  const findRow = mcid => rows.find(g => g.mcid.toLowerCase() === String(mcid).toLowerCase());
  const same = (g, u) =>
    g.mcid.toLowerCase() === String(u.mcid || '').toLowerCase() || !!(g.uuid && u.id && norm(g.uuid) === norm(u.id));
  const taken = m => getRegistered().some(u => same(m, u));
  const gas = async body => {
    const r = await gasCall(body);
    if (!r || !r.ok) throw new Error('スプレッドシートの更新に失敗しました（GASを新しいバージョンで再デプロイしましたか？）' + (r && r.error ? '：' + r.error : ''));
    return r;
  };
  const save = g => gas({ action: 'batch', ops: [{ t: 'ghosts', op: 'upsert', row: g }] });
  const del = list => gas({ action: 'batch', ops: list.map(g => ({ t: 'ghosts', op: 'delete', row: { mcid: g.mcid } })) });

  // シートから読み直す（起動時と、1分ごとの同期のときに呼ぶ）。手で書いた行はUUIDを自動で埋める
  async function reload() {
    if (busy) return;
    const r = await gasCall({ action: 'ghosts' });
    if (!r || !r.ok) { console.error('[ghosts] シートの読み込みに失敗:', r && r.error); return; }
    const before = JSON.stringify(rows);
    rows = r.ghosts;
    for (const g of rows.filter(x => !x.uuid && !missed.has(x.mcid.toLowerCase()))) {
      const m = await lookup(g.mcid);
      if (m) { g.uuid = m.uuid; await save(g); } else missed.add(g.mcid.toLowerCase());
    }
    if (JSON.stringify(rows) !== before) onChange();
  }

  // /api/players と /api/player/:id に足す表示用の一覧（ログイン済みの人は自動で除く）
  function players() {
    const cfg = getCfg(), reg = getRegistered();
    return rows.filter(g => !reg.some(u => same(g, u))).map(g => {
      const ratings = parse(g.ratings);
      const points = Object.values(ratings).reduce((s, t) => s + (cfg.tierPoints[t] || 0), 0);
      return { id: g.uuid || 'ghost-' + g.mcid.toLowerCase(), mcid: g.mcid, color: '', ratings, points, title: titleOf(points, ratings), ghost: true };
    }).filter(p => Object.keys(p.ratings).length);
  }

  // 本人がログインした時に呼ぶ → その人のゴーストを消す
  async function removeFor(user) {
    const hit = rows.filter(g => same(g, user));
    if (!hit.length) return;
    rows = rows.filter(g => !hit.includes(g));
    onChange();                // 先に画面へ知らせる（シートの行は、そのあと消す）
    await del(hit);
  }

  // 個別指定（例: wemmbu を mace の HT2 に）。tier が空ならその種目を外す
  async function setTier(mcid, event, tier) {
    const cfg = getCfg();
    if (!cfg.events.some(e => e.id === event)) throw new Error('種目が正しくありません');
    const T = tier ? cfg.tiers.find(x => x.toUpperCase() === String(tier).toUpperCase()) : '';
    if (tier && !T) throw new Error('Tierが正しくありません');
    const m = await lookup(mcid);
    if (!m) throw new Error('そのMCIDは見つかりませんでした');
    if (taken(m)) throw new Error('すでにログイン済みの人です（「Tierを直接設定」を使ってください）');
    let g = findRow(m.mcid);
    if (!g) { g = { mcid: m.mcid, ratings: '', uuid: m.uuid }; rows.push(g); }
    const r = parse(g.ratings);
    if (T) r[event] = T; else delete r[event];
    g.ratings = stringify(r);
    if (Object.keys(r).length) await save(g);
    else { rows = rows.filter(x => x !== g); await del([g]); }
    onChange();
  }

  // ランダムな種目に、確率で重み付けしたランダムなTierを付ける。
  // high=true（高Tier設定）：Tierを3〜6個持ち、HT4が中心（HT4以上が出やすく、HT4より下はまれ）
  function randomRatings(high = false) {
    const cfg = getCfg();
    const evs = shuffle(cfg.events.map(e => e.id));
    const r = {};
    const hw = t => HIGH.weights[String(t).toUpperCase()] || 0;
    const hts = cfg.tiers.filter(t => hw(t) > 0);
    if (high && hts.length) {
      const n = Math.min(evs.length, wpick(Object.keys(HIGH.counts).map(Number), k => HIGH.counts[k]));
      evs.slice(0, n).forEach(e => { r[e] = wpick(hts, hw); });
      return r;
    }
    const ws = tierWeights(cfg.tiers), sum = ws.reduce((a, b) => a + b, 0);
    const pickTier = () => {
      let x = Math.random() * sum;
      for (let i = 0; i < ws.length; i++) { x -= ws[i]; if (x <= 0) return cfg.tiers[i]; }
      return cfg.tiers[0];
    };
    const cw = SEED.eventCounts.slice(0, evs.length);
    let x = Math.random() * cw.reduce((a, b) => a + b, 0), n = 1;
    for (let i = 0; i < cw.length; i++) { x -= cw[i]; if (x <= 0) { n = i + 1; break; } }
    evs.slice(0, n).forEach(e => { r[e] = pickTier(); });
    return r;
  }

  // 名前の候補を10個ずつ確認して、実在して未登録の人を count 人まで足す（共通の処理）。high=高Tier設定
  async function fillFrom(nextBatch, count, high = false) {
    busy = true;
    const fresh = [];
    let limited = false, tries = 0, fails = 0, lastErr = '';
    const t0 = Date.now();
    try {
      while (fresh.length < count && tries < 100 && Date.now() - t0 < 60000) {
        const batch = nextBatch();
        if (!batch) break;
        tries++;
        let found;
        try { found = await lookupMany(batch); fails = 0; }
        catch (e) {
          if (e.rate) { limited = true; break; }
          fails++; lastErr = e.message;
          console.error('[ghosts] 名前の確認に失敗:', e.message);
          if (fails >= 3) break;
          continue;
        }
        for (const m of found) {
          if (fresh.length >= count) break;
          if (findRow(m.mcid) || fresh.some(f => f.mcid.toLowerCase() === m.mcid.toLowerCase()) || taken(m)) continue;
          fresh.push({ mcid: m.mcid, ratings: stringify(randomRatings(high)), uuid: m.uuid });
        }
        await sleep(300);
      }
      console.log('[ghosts] 自動追加: ' + fresh.length + '人' + (high ? '（高Tier）' : '') + ' / 確認' + tries + '回 / ' + (Date.now() - t0) + 'ms');
      if (fresh.length) {
        await gas({ action: 'batch', ops: fresh.map(g => ({ t: 'ghosts', op: 'upsert', row: g })) });
        rows.push(...fresh);
        onChange();
      } else if (fails >= 3) {
        throw new Error('Mojangに接続できませんでした（' + lastErr + '）。少し待ってからもう一度試してください');
      }
    } finally { busy = false; }
    return { added: fresh.length, limited };
  }

  // 自動：実在しそうな名前をランダムに作って、実在した人を追加する
  const seedAuto = (count, high) => fillFrom(() => [...new Set(Array.from({ length: 10 }, randomName))], count, high);

  // 手動：貼り付けたMCIDの中から、実在してて未登録の人をランダムに追加する
  function seedList(namesText, count, high) {
    const names = shuffle([...new Set(String(namesText || '').split(/[\s,、]+/).filter(n => /^\w{3,16}$/.test(n)))]).slice(0, 300);
    let i = 0;
    return fillFrom(() => (i < names.length ? names.slice(i, (i += 10)) : null), count, high);
  }

  async function clear() {
    const list = rows;
    rows = [];
    for (let i = 0; i < list.length; i += 50) await del(list.slice(i, i + 50));
    onChange();
  }

  // 管理者だけが使える操作を、socketに登録する（isAdmin: socket => true/false）
  function attach(socket, isAdmin) {
    const guard = fn => async (data, cb) => {
      cb = typeof cb === 'function' ? cb : () => {};
      if (!isAdmin(socket)) return cb({ error: '管理者だけが使えます' });
      try { cb((await fn(data || {})) || { ok: true }); }
      catch (e) { cb({ error: e.message || '失敗しました' }); }
    };
    const n = d => Math.min(100, Math.max(1, +d.count || 10));
    socket.on('admin:ghostSet', guard(d => setTier(String(d.mcid || '').trim(), d.event, d.tier)));
    socket.on('admin:ghostAuto', guard(async d => ({ ok: true, ...(await seedAuto(n(d), !!d.high)), total: rows.length })));
    socket.on('admin:ghostSeed', guard(async d => ({ ok: true, ...(await seedList(d.names, n(d), !!d.high)), total: rows.length })));
    socket.on('admin:ghostClear', guard(() => clear()));
  }

  return { reload, players, removeFor, attach };
}

module.exports = createGhosts;
createGhosts.tierWeights = tierWeights;
