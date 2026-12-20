// eBay 自動リサーチ
// キーワードごとに eBay の落札済み（Sold）を集計し、指定期間に一定数以上売れているものだけを残す。
// 条件を満たしたものは、ヤフオク・メルカリ・ブックオフの出品価格も調べて比較する。
// 各サイトはバックグラウンドのタブで開き、ページ上の表示から読み取る（終わったら閉じる）。

const state = { running: false, stop: false };
const resultMap = new Map();
const SAVE_KEY = 'researchSaved';
const SETTINGS_KEY = 'researchSettings';

function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }
function $(id) { return document.getElementById(id); }

function esc(str) {
  return String(str == null ? '' : str).replace(/[&<>"']/g, c => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
  }[c]));
}

function yen(n) { return n == null ? '-' : '¥' + Math.round(n).toLocaleString('ja-JP'); }
function usd(n) { return n == null ? '-' : '$' + Number(n).toFixed(2); }

function log(msg, cls) {
  const el = $('status-log');
  const line = document.createElement('div');
  line.className = 'log-line' + (cls ? ' ' + cls : '');
  const t = new Date().toLocaleTimeString('ja-JP', { hour12: false });
  line.textContent = '[' + t + '] ' + msg;
  el.appendChild(line);
  el.scrollTop = el.scrollHeight;
}

// ---------------------------------------------------------------- タブを開いて読み取る

// 指定タブの読み込み完了を待つ。すでに完了していればすぐ返す
function waitForComplete(tabId, timeoutMs) {
  return new Promise(resolve => {
    let done = false;
    const finish = ok => {
      if (done) return;
      done = true;
      chrome.tabs.onUpdated.removeListener(onUpdated);
      clearTimeout(timer);
      resolve(ok);
    };
    const onUpdated = (id, info) => {
      if (id === tabId && info.status === 'complete') finish(true);
    };
    chrome.tabs.onUpdated.addListener(onUpdated);
    const timer = setTimeout(() => finish(false), timeoutMs || 30000);
    chrome.tabs.get(tabId).then(tab => {
      // 作った直後は about:blank のまま status が complete のことがあるので、それを除く
      if (tab && tab.status === 'complete' && tab.url && tab.url !== 'about:blank') finish(true);
    }).catch(() => {});
  });
}

// URL を非アクティブのタブで開き、extractor を実行して、タブを閉じる
async function scrapePage(url, extractor, label, args) {
  let tab = null;
  try {
    tab = await chrome.tabs.create({ url, active: false });
    const loaded = await waitForComplete(tab.id, 30000);
    if (!loaded) {
      log(label + ': ページの読み込みが時間切れになりました', 'error');
      return { items: [] };
    }
    await sleep(1500); // 遅れて描画されるサイト（メルカリなど）を待つ
    if (state.stop) return { items: [] };
    // eBay の落札済み検索はログインが必要。ログイン画面に飛ばされたら分かるようにする
    let finalUrl = '';
    try { const t = await chrome.tabs.get(tab.id); finalUrl = (t && t.url) || ''; } catch (e) { /* タブが閉じた */ }
    if (/signin\.ebay\.|splashui\/challenge/i.test(finalUrl)) {
      return { items: [], loginRequired: true, pageUrl: finalUrl };
    }
    const results = await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      func: extractor,
      args: args || []
    });
    const res = results && results[0] ? results[0].result : null;
    if (!res || !Array.isArray(res.items)) return { items: [] };
    return res;
  } catch (e) {
    log(label + ': 読み取りに失敗しました（' + ((e && e.message) || e) + '）', 'error');
    return { items: [] };
  } finally {
    if (tab && tab.id != null) {
      try { await chrome.tabs.remove(tab.id); } catch (e) { /* すでに閉じている */ }
    }
  }
}

// ---------------------------------------------------------------- ページ読み取り関数
// これらは executeScript でそのままページに渡されるため、外側の変数を参照しないこと。

// eBay の落札済み検索結果
// 2026年の eBay はカードの作りが変わり（li.su-item-card）、日本語表示では価格が円・日付が「販売済み 2026年9月18日」になる。
async function extractEbay(rate) {
  const sleepLocal = ms => new Promise(r => setTimeout(r, ms));
  for (let i = 0; i < 24; i++) {
    if (document.querySelector('li.su-item-card, li.s-item, .s-item, a[href*="/itm/"]')) break;
    await sleepLocal(500);
  }
  const usdRate = (typeof rate === 'number' && isFinite(rate) && rate > 0) ? rate : 150;
  const MONTHS = { jan: 0, feb: 1, mar: 2, apr: 3, may: 4, jun: 5, jul: 6, aug: 7, sep: 8, oct: 9, nov: 10, dec: 11 };
  const monthIndex = name => MONTHS[String(name).toLowerCase().slice(0, 3)];
  const seen = new Map();
  const anchors = Array.from(document.querySelectorAll('a[href*="/itm/"]'));
  for (const a of anchors) {
    let id = '';
    try { id = new URL(a.href, location.href).pathname; } catch (e) { continue; }
    if (!/^\/itm\/\d+/.test(id)) continue;
    const card = a.closest('li.su-item-card, li.s-item, .s-item, .s-card, li') || a.closest('div');
    if (!card) continue;
    const text = (card.innerText || '').replace(/\u00a0/g, ' ').replace(/\s+/g, ' ').trim();
    if (!text) continue;

    const titleEl = card.querySelector('.su-item-card__title, .s-item__title, [class*="item-card__title"], [class*="item__title"]');
    let title = ((titleEl ? titleEl.innerText : '') || (a.innerText || '')).replace(/\s+/g, ' ').trim();
    if (!title || /^shop on ebay$/i.test(title)) continue;

    const priceEl = card.querySelector('.su-item-card__price, .s-item__price, [class*="item-card__price"], [class*="item__price"]');
    const priceText = String((priceEl ? priceEl.innerText : '') || text).replace(/\u00a0/g, ' ');
    let price = null;
    const um = priceText.match(/US\$\s*([\d,]+(?:\.\d{1,2})?)/i) || priceText.match(/\$\s*([\d,]+(?:\.\d{1,2})?)/);
    if (um) {
      price = parseFloat(um[1].replace(/,/g, ''));
    } else {
      const jm = priceText.match(/(?:¥|￥)\s*([\d,]+)/) || priceText.match(/([\d,]+)\s*円/);
      if (jm) price = parseInt(jm[1].replace(/,/g, ''), 10) / usdRate;
    }
    if (price == null || !isFinite(price) || price <= 0) continue;

    const tagEl = card.querySelector('.su-item-card__subtitle, [class*="item-card__subtitle"], .s-item__title--tag, .s-item__caption--signal, [class*="caption--signal"], [class*="title--tag"]');
    const tagText = (((tagEl ? tagEl.innerText : '') || '') + ' ' + text).replace(/\s+/g, ' ');
    let soldAt = null;
    // 日本語: 販売済み 2026年9月18日
    let dm = tagText.match(/販売済み\s*(\d{4})年\s*(\d{1,2})月\s*(\d{1,2})日/);
    if (dm) {
      soldAt = new Date(parseInt(dm[1], 10), parseInt(dm[2], 10) - 1, parseInt(dm[3], 10), 12).getTime();
    }
    // 英語: Sold Oct 12, 2026 / Sold 12 Oct 2026
    if (soldAt == null) {
      dm = tagText.match(/Sold\s+([A-Z][a-z]{2,8}\.?\s+\d{1,2},?\s+\d{4})/) ||
           tagText.match(/Sold\s+(\d{1,2}\s+[A-Z][a-z]{2,8}\.?,?\s+\d{4})/);
      if (dm) {
        const t = Date.parse(dm[1]);
        if (!isNaN(t)) soldAt = t;
      }
    }
    // 英語（年なし）: Sold Sep-21 14:35 / Sold 21-Sep 14:35
    if (soldAt == null) {
      let mon = null, day = null;
      dm = tagText.match(/Sold\s+([A-Z][a-z]{2,8})\.?[-\s](\d{1,2})(?:[,\s]+\d{1,2}:\d{2})?/);
      if (dm) { mon = monthIndex(dm[1]); day = parseInt(dm[2], 10); }
      if (mon == null) {
        dm = tagText.match(/Sold\s+(\d{1,2})[-\s]([A-Z][a-z]{2,8})\.?(?:[,\s]+\d{1,2}:\d{2})?/);
        if (dm) { day = parseInt(dm[1], 10); mon = monthIndex(dm[2]); }
      }
      if (mon != null && day != null) {
        const now = new Date();
        let t = new Date(now.getFullYear(), mon, day, 12).getTime();
        if (t > now.getTime() + 86400000) t = new Date(now.getFullYear() - 1, mon, day, 12).getTime();
        soldAt = t;
      }
    }
    if (soldAt != null && isNaN(soldAt)) soldAt = null;

    const item = { id, title, price, soldAt, url: location.origin + id };
    const prev = seen.get(id);
    if (!prev || (prev.soldAt == null && soldAt != null) || (prev.title.length < title.length)) {
      seen.set(id, item);
    }
  }
  return { items: Array.from(seen.values()), pageTitle: document.title, pageUrl: location.href };
}

// ヤフオク（開催中・落札済みのどちらのページにも対応）
async function extractYahoo() {
  const sleepLocal = ms => new Promise(r => setTimeout(r, ms));
  for (let i = 0; i < 24; i++) {
    if (document.querySelector('a[href*="/jp/auction/"]')) break;
    await sleepLocal(500);
  }
  const map = new Map();
  for (const a of Array.from(document.querySelectorAll('a[href*="/jp/auction/"]'))) {
    const m = a.href.match(/\/jp\/auction\/([a-z0-9]+)/i);
    if (!m) continue;
    const id = m[1];
    // 価格を含む一番近い親を探す
    let card = a;
    for (let k = 0; k < 6 && card && card !== document.body; k++) {
      if (/\d\s*円/.test(card.innerText || '')) break;
      card = card.parentElement;
    }
    const text = ((card ? card.innerText : '') || '').replace(/\s+/g, ' ').trim();
    // 商品名だけを残す（「現在 572円 ＋送料910円 7 2時間」のような価格・残り時間を除く）
    const linkText = (a.innerText || '').replace(/\s+/g, ' ').trim()
      .replace(/\s*(?:現在|即決|落札)\s*[\d,]+\s*円.*$/, '').trim();
    const cur = map.get(id) || { id, title: '', price: null, url: a.href.split('?')[0] };
    if (linkText.length > cur.title.length && !/^\d+$/.test(linkText)) cur.title = linkText;
    const pm = text.match(/落札\s*([\d,]+)\s*円/) ||
               text.match(/(?:現在|即決)\s*([\d,]+)\s*円/) ||
               text.match(/([\d,]+)\s*円/);
    if (pm) cur.price = parseInt(pm[1].replace(/,/g, ''), 10);
    map.set(id, cur);
  }
  return { items: Array.from(map.values()).filter(x => x.price != null), pageTitle: document.title, pageUrl: location.href };
}

// メルカリの検索結果（描画後に読み取る）
async function extractMercari() {
  const sleepLocal = ms => new Promise(r => setTimeout(r, ms));
  const hasPriced = () => Array.from(document.querySelectorAll('a[href*="/item/"]'))
    .some(a => /[¥￥]\s*[\d,]/.test(a.innerText || ''));
  for (let i = 0; i < 30; i++) {
    if (hasPriced()) break;
    await sleepLocal(500);
  }
  const map = new Map();
  for (const a of Array.from(document.querySelectorAll('a[href*="/item/"]'))) {
    const m = a.href.match(/\/item\/(m[0-9a-zA-Z]+)/);
    if (!m) continue;
    const id = m[1];
    const text = (a.innerText || '').replace(/\s+/g, ' ').trim();
    const pm = text.match(/[¥￥]\s*([\d,]+)/);
    const cur = map.get(id) || { id, title: '', price: null, url: 'https://jp.mercari.com/item/' + id };
    if (pm) cur.price = parseInt(pm[1].replace(/,/g, ''), 10);
    let t = text.replace(/^.*?[¥￥]\s*[\d,]+\s*/, '').trim();
    if (!t) {
      const img = a.querySelector('img[alt]');
      // 画像の alt は「…のサムネイル」で終わることがある。これは商品名ではないので除く
      if (img) t = (img.alt || '').replace(/のサムネイル$/, '').trim();
    }
    if (t && t.length > cur.title.length && !/^[¥￥]/.test(t)) cur.title = t;
    map.set(id, cur);
  }
  return { items: Array.from(map.values()).filter(x => x.price != null && x.title), pageTitle: document.title, pageUrl: location.href };
}

// ブックオフ公式オンラインストアの検索結果
async function extractBookoff() {
  const sleepLocal = ms => new Promise(r => setTimeout(r, ms));
  for (let i = 0; i < 24; i++) {
    if (document.querySelector('.productItem, a[href*="/item/"]')) break;
    await sleepLocal(500);
  }
  const items = [];
  for (const card of Array.from(document.querySelectorAll('.productItem'))) {
    const titleEl = card.querySelector('.productItem__title');
    const priceEl = card.querySelector('.productItem__price');
    const a = card.querySelector('a.productItem__link[href], a[href*="/item/"]') || card.querySelector('a[href]');
    const title = ((titleEl ? titleEl.innerText : '') || '').replace(/\s+/g, ' ').trim();
    const priceText = ((priceEl ? priceEl.innerText : '') || '').replace(/\s+/g, ' ');
    const pm = priceText.match(/([\d,]+)\s*円/);
    const price = pm ? parseInt(pm[1].replace(/,/g, ''), 10) : null;
    if (title && price != null) {
      items.push({ title, price, url: a ? a.href : '' });
    }
  }
  return { items, pageTitle: document.title, pageUrl: location.href };
}

// ---------------------------------------------------------------- URL と集計

function ebaySoldUrl(keyword) {
  return 'https://www.ebay.com/sch/i.html?_nkw=' + encodeURIComponent(keyword) +
    '&LH_Sold=1&LH_Complete=1&_sop=13&_ipg=240';
}
function yahooUrl(keyword) {
  return 'https://auctions.yahoo.co.jp/search/search?p=' + encodeURIComponent(keyword) + '&n=50';
}
function mercariUrl(keyword) {
  return 'https://jp.mercari.com/search?keyword=' + encodeURIComponent(keyword);
}
function bookoffUrl(keyword) {
  return 'https://shopping.bookoff.co.jp/search/keyword/' + encodeURIComponent(keyword);
}

// 落札商品を商品ごとにまとめ、一番多く売れている商品を返す。
// 商品名から状態・グレード・宣伝の言葉だけを除き、残った単語（カード名・型番・セット名など）が
// すべて同じものを同じ商品として数える。似ているだけの別商品はまとめない。
const TOP_NOISE = new Set(['pokemon','tcg','card','cards','nm','lp','mp','hp','mint','near','fresh','pack','rare','holo','reverse','full','art','secret','ultra','illustration','shiny','vault','english','en','japanese','jp','new','sealed','lot','promo','stamp','gem','psa','cgc','ace','bg','company','the','for','sale','and','with','common','uncommon','sv','perfect','subgrades','moderately','played','very','good','excellent','lightly','heavy',
  '美品','良好品','新品','未使用','送料無料','送料込み','匿名配送','即発送','即日発送']);

function findTopProduct(items) {
  const keyOf = title => Array.from(new Set(String(title || '').toLowerCase()
    .replace(/[^a-z0-9\u3040-\u30ff\u4e00-\u9fff/]+/g, ' ')
    .split(' ')
    .map(w => w.replace(/^\/+|\/+$/g, ''))
    .filter(w => w && !TOP_NOISE.has(w) && !/^\d{1,4}$/.test(w)))).sort().join(' ');
  const groups = new Map();
  for (const it of items) {
    const k = keyOf(it.title);
    if (!k) continue;
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k).push(it);
  }
  let top = null;
  for (const list of groups.values()) {
    const n = list.length;
    const avg = list.reduce((s, x) => s + x.price, 0) / n;
    // 代表の商品名: 同じ名前が一番多いもの。同じ数なら短いもの。長さも同じなら文字コード順で先のもの
    const counts = new Map();
    for (const x of list) counts.set(x.title, (counts.get(x.title) || 0) + 1);
    let title = list[0].title, bestN = -1;
    for (const [t, c] of counts) {
      if (c > bestN || (c === bestN && (t.length < title.length || (t.length === title.length && t < title)))) {
        title = t; bestN = c;
      }
    }
    if (!top || n > top.count || (n === top.count && avg > top.avg)) top = { title, count: n, avg };
  }
  return top;
}

// 商品名を単語に分ける（5.8 の照合用。ノイズ語も数字も除かない）
function titleWords(title) {
  return String(title || '').toLowerCase()
    .replace(/[^a-z0-9\u3040-\u30ff\u4e00-\u9fff/]+/g, ' ')
    .split(' ')
    .map(w => w.replace(/^\/+|\/+$/g, ''))
    .filter(Boolean);
}

// eBay の一番売れている商品を、同じ商品を見つけるための単語に変える（指示書 5.8）。
// 5.4 と同じように単語に分け、状態・グレード・宣伝の言葉と1〜4桁の数字だけの語を除く。
// 残った単語を前から最大8語使う。
function productTokens(title) {
  const words = titleWords(title).filter(w => !TOP_NOISE.has(w) && !/^\d{1,4}$/.test(w));
  return Array.from(new Set(words)).slice(0, 8);
}
function productQuery(title) {
  return productTokens(title).join(' ');
}

// 互換品・コピー品・レプリカは、型番が同じでも別物。同じ商品に数えない（指示書 5.8）。
// 英語の単語は前後の文字を見て、別の単語の一部には当てない。
const FAKE_PRODUCT_RE = /互換|コピー|レプリカ|模造|複製|偽物|贋物|パチモン|海賊版|compatible|compatibility|clone|replica|reproduction|repro|fake|bootleg|(?:^|[^a-z])(?:moc|copy)(?:[^a-z]|$)/i;
function isFakeProduct(title) {
  return FAKE_PRODUCT_RE.test(String(title || ''));
}

// セットの付属品だけの出品（ミニフィグ、説明書、スタンド、単体パーツなど）は、セット本体ではない。
// 型番が同じでも、それを最安に入れると利益が実際より高く出るので同じ商品に数えない（指示書 5.8）。
// 「本体」「フルセット」「一式」など、セット全体だと分かる言葉がある出品は除かない。
// 「のみ」「だけ」「only」は使わない。付属品の言葉がないセット全体の出品を落とさないため。
const ACCESSORY_RE = /ミニフィグ|フィグ|説明書|取説|スタンド|パーツ|部品|単体|単品|空箱|ジャンク|電飾|ライトキット|台座|(?:^|[^a-z])(?:led|stand|parts?|manual|manuals|instructions?|accessor(?:y|ies)|junk|minifigs?|minifigures?)(?:[^a-z]|$)/i;
const FULL_SET_RE = /本体|フルセット|一式|完品|全て|全部|揃|セット内容|complete|full set|sealed|with box/i;
function isAccessoryOnly(title) {
  const t = String(title || '');
  return ACCESSORY_RE.test(t) && !FULL_SET_RE.test(t);
}

// 国内サイトの出品が、eBay の一番売れている商品と同じ商品か（指示書 5.8）。
// 型番・カード番号が商品名にあれば、その番号が入っていることを必須にする。
// 番号がなければ、商品名の単語の半分以上が入っていれば同じとみなす。
function isSameProduct(itemTitle, tokens, productTitle) {
  if (!tokens || tokens.length === 0) return false;
  if (isFakeProduct(itemTitle)) return false;
  // eBay で一番売れている商品自体が付属品（ミニフィグなど）のときは、付属品を除かない
  if (isAccessoryOnly(itemTitle) && !isAccessoryOnly(productTitle)) return false;
  const words = new Set(titleWords(itemTitle));
  const numberTokens = tokens.filter(t => /\d/.test(t));
  if (numberTokens.length > 0) {
    return numberTokens.some(t => words.has(t));
  }
  let hit = 0;
  for (const t of tokens) if (words.has(t)) hit++;
  return hit >= Math.ceil(tokens.length / 2);
}

// 価格の一覧から件数・最安・平均を出す
function summarize(items) {
  const list = (items || []).filter(x => typeof x.price === 'number' && isFinite(x.price) && x.price > 0);
  if (list.length === 0) return { count: 0, min: null, avg: null, items: [] };
  const sorted = list.slice().sort((a, b) => a.price - b.price);
  const sum = sorted.reduce((acc, x) => acc + x.price, 0);
  return { count: sorted.length, min: sorted[0].price, avg: sum / sorted.length, items: sorted };
}

// 仕入上限（円）: eBay平均(円) − eBay手数料 − 固定手数料 − 目標利益
function buyLimitCalc(ebayYen, feeRate, fixedFee, rate, targetMargin) {
  if (ebayYen == null) return null;
  return ebayYen - ebayYen * feeRate - fixedFee * rate - ebayYen * targetMargin;
}

// ---------------------------------------------------------------- 保存と復元

// 保存するデータを軽くする（詳細の一覧は画面と同じ上限まで）
function trimmedJp(s) {
  if (!s) return s;
  return Object.assign({}, s, { items: (s.items || []).slice(0, 5) });
}
function trimmedResult(r) {
  const copy = Object.assign({}, r);
  copy.ebayItems = (r.ebayItems || []).slice().sort((a, b) => (b.soldAt || 0) - (a.soldAt || 0)).slice(0, 50);
  copy.ebayStats = Object.assign({}, r.ebayStats, { items: [] });
  copy.yahoo = trimmedJp(r.yahoo);
  copy.mercari = trimmedJp(r.mercari);
  copy.bookoff = trimmedJp(r.bookoff);
  return copy;
}
async function saveResults(cfg) {
  if (!allResults.length || !chrome.storage || !chrome.storage.local) return;
  try {
    await chrome.storage.local.set({ [SAVE_KEY]: { savedAt: Date.now(), cfg, results: allResults.map(trimmedResult) } });
  } catch (e) { /* 保存できなくても結果は画面に残す */ }
}
// 設定だけを別に保存する（結果が0件でも次に開いたとき同じ設定で始められる）
function saveSettings() {
  if (!chrome.storage || !chrome.storage.local) return;
  const s = {
    keywords: $('keywords').value,
    minSold: $('min-sold').value,
    months: $('months').value,
    rate: $('rate').value,
    feeRate: $('fee-rate').value,
    fixedFee: $('fixed-fee').value,
    targetMargin: $('target-margin').value,
    jpEnabled: $('jp-sites').checked,
    onlyMain: $('only-main').checked,
    sort: $('sort').value
  };
  try { chrome.storage.local.set({ [SETTINGS_KEY]: s }).catch(() => {}); } catch (e) { /* 保存できなくてもよい */ }
}
let settingsTimer = null;
function scheduleSaveSettings() {
  clearTimeout(settingsTimer);
  settingsTimer = setTimeout(saveSettings, 400);
}
async function restoreSettings() {
  if (!chrome.storage || !chrome.storage.local) return;
  let s = null;
  try {
    const obj = await chrome.storage.local.get(SETTINGS_KEY);
    s = obj && obj[SETTINGS_KEY];
  } catch (e) { return; }
  if (!s) return;
  if (typeof s.keywords === 'string') $('keywords').value = s.keywords;
  if (s.minSold != null) $('min-sold').value = s.minSold;
  if (s.months != null) $('months').value = s.months;
  if (s.rate != null) $('rate').value = s.rate;
  if (s.feeRate != null) $('fee-rate').value = s.feeRate;
  if (s.fixedFee != null) $('fixed-fee').value = s.fixedFee;
  if (s.targetMargin != null) $('target-margin').value = s.targetMargin;
  if (typeof s.jpEnabled === 'boolean') $('jp-sites').checked = s.jpEnabled;
  if (typeof s.onlyMain === 'boolean') $('only-main').checked = s.onlyMain;
  if (s.sort) $('sort').value = s.sort;
}

async function restoreResults() {
  if (!chrome.storage || !chrome.storage.local) return;
  let data = null;
  try {
    const obj = await chrome.storage.local.get(SAVE_KEY);
    data = obj && obj[SAVE_KEY];
  } catch (e) { return; }
  if (!data || !Array.isArray(data.results) || data.results.length === 0) return;
  const cfg = data.cfg || {};
  if (Array.isArray(cfg.keywords)) $('keywords').value = cfg.keywords.join('\n');
  if (cfg.minSold) $('min-sold').value = cfg.minSold;
  if (cfg.months) $('months').value = cfg.months;
  if (cfg.rate) $('rate').value = cfg.rate;
  if (typeof cfg.feeRate === 'number') $('fee-rate').value = +(cfg.feeRate * 100).toFixed(2);
  if (typeof cfg.fixedFee === 'number') $('fixed-fee').value = cfg.fixedFee;
  if (typeof cfg.targetMargin === 'number') $('target-margin').value = +(cfg.targetMargin * 100).toFixed(1);
  $('jp-sites').checked = cfg.jpEnabled !== false;
  allResults = [];
  for (const r of data.results) {
    allResults.push(r);
    renderRow(r);
    if (r.met) renderDetails(r);
  }
  updateSummary();
  const t = data.savedAt ? new Date(data.savedAt).toLocaleString('ja-JP') : '';
  log('保存した結果を読み込みました' + (t ? '（' + t + '）' : '') + '。消すときは「結果をクリア」を押してください', 'info');
}

// ---------------------------------------------------------------- スプレッドシートへコピー

function localDateStr() {
  const d = new Date();
  return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
}

// 「価格調査」の A〜K 列に貼れる1行（タブ区切り）
function sheetRowText(r) {
  const e = r.ebayStats || {};
  const count = e.count || 0;
  const avg = e.avg != null ? Number(e.avg) : null;
  return [
    r.keyword,
    localDateStr(),
    'eBay落札（自動リサーチ）',
    '',
    avg != null ? avg.toFixed(2) : '',
    '0',
    avg != null ? avg.toFixed(2) : '',
    r.ebayYen != null ? String(Math.round(r.ebayYen)) : '',
    count ? count + '件' : '',
    count ? String(count) : '',
    ebaySoldUrl(r.keyword)
  ].join('\t');
}
async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch (e) {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    let ok = false;
    try { ok = document.execCommand('copy'); } catch (err) { ok = false; }
    document.body.removeChild(ta);
    return ok;
  }
}

// 絞り込みで隠す行かどうか
function shouldHide(r) {
  const onlyMet = $('filter-met') && $('filter-met').checked;
  const onlyProfit = $('filter-profit') && $('filter-profit').checked;
  return (onlyMet && !r.met) || (onlyProfit && !(r.profit != null && r.profit >= 0));
}
function applyFilters() {
  for (const r of resultMap.values()) {
    const hide = shouldHide(r);
    const tr = document.getElementById('row-' + r.index);
    if (tr) tr.style.display = hide ? 'none' : '';
    const det = document.getElementById('detail-' + r.index);
    if (det) det.style.display = hide ? 'none' : '';
  }
  updateSummary();
}

// ---------------------------------------------------------------- 画面の描画

function renderRow(result) {
  resultMap.set(result.index, result);
  const tbody = $('result-body');
  let tr = document.getElementById('row-' + result.index);
  if (!tr) {
    tr = document.createElement('tr');
    tr.id = 'row-' + result.index;
    if (!result.met) tr.className = 'not-met';
    tbody.appendChild(tr);
  }

  const e = result.ebayStats;
  const y = result.yahoo;
  const m = result.mercari;
  const b = result.bookoff;
  const jpMin = result.jpMin;
  const ebayYen = result.ebayYen;
  const diff = result.diff;

  const soldTitle = result.dateUnknown
    ? 'eBayの落札日を読み取れなかったため、取得できた件数で数えています'
    : '期間内の落札数' + (result.undated ? '（日付不明 ' + result.undated + '件は除く）' : '');

  tr.innerHTML =
    '<td class="kw c-kw">' + esc(result.keyword) +
      (result.met ? '' : '<br><span class="muted" style="font-weight:normal">' + (result.loginRequired ? 'eBay未ログイン' : '条件未達') + '</span>' +
        (result.loginRequired ? '<br><button type="button" class="login-btn">eBay にログイン</button>' : '')) + '</td>' +
    '<td class="top-product c-top">' + topProductHtml(result.topProduct, usd, '') +
      topProductHtml(y && y.topProduct, yen, 'ヤフオク: ') +
      topProductHtml(m && m.topProduct, yen, 'メルカリ: ') +
      topProductHtml(b && b.topProduct, yen, 'ブックオフ: ') + '</td>' +
    '<td class="group-ebay c-n" title="' + esc(soldTitle) + '">' + (result.ebayLoaded ? e.count + (result.capped ? '+' : '') : '-') + '</td>' +
    '<td class="group-ebay c-avg">' + usd(e.avg) + '</td>' +
    '<td class="group-ebay c-min">' + usd(e.min) + '</td>' +
    '<td class="group-ebay c-max">' + usd(result.ebayMax) + '</td>' +
    jpCells(y, 'y') + jpCells(m, 'm') + jpCells(b, 'b') +
    '<td class="group-result c-jpmin">' + yen(jpMin) + '</td>' +
    '<td class="group-result c-yen">' + yen(result.productYen) + '</td>' +
    '<td class="group-result c-diff ' + (diff == null ? 'muted' : diff >= 0 ? 'ok' : 'ng') + '">' +
      (diff == null ? '-' : (diff >= 0 ? '+' : '-' ) + '¥' + Math.abs(Math.round(diff)).toLocaleString('ja-JP')) + '</td>' +
    '<td class="group-result c-limit">' + yen(result.buyLimit) + '</td>' +
    '<td class="group-result c-profit ' + (result.profit == null ? 'muted' : result.profit >= 0 ? 'ok' : 'ng') + '">' +
      (result.profit == null ? '-' : (result.profit >= 0 ? '+' : '-') + '¥' + Math.abs(Math.round(result.profit)).toLocaleString('ja-JP')) + '</td>' +
    '<td class="copy-cell c-copy"><button type="button" class="copy-btn" data-index="' + result.index + '">コピー</button></td>';
  tr.style.display = shouldHide(result) ? 'none' : '';
  applySort();
}

// 並べ替えの値（数字が大きいものを上にする）
function sortValue(r, mode) {
  if (mode === 'profit') return r.profit == null ? -Infinity : r.profit;
  if (mode === 'diff') return r.diff == null ? -Infinity : r.diff;
  if (mode === 'count') return (r.ebayStats && r.ebayStats.count) || 0;
  return r.index;
}

// 選択した順に表と詳細を並べ直す
function applySort() {
  if (!$('sort')) return;
  const mode = $('sort').value || 'input';
  const list = allResults.slice();
  if (mode === 'input') {
    list.sort((a, b) => a.index - b.index);
  } else {
    list.sort((a, b) => {
      const va = sortValue(a, mode);
      const vb = sortValue(b, mode);
      if (va !== vb) return vb > va ? 1 : -1;
      return a.index - b.index;
    });
  }
  const tbody = $('result-body');
  const details = $('details');
  for (const r of list) {
    const tr = document.getElementById('row-' + r.index);
    if (tr) tbody.appendChild(tr);
    const d = document.getElementById('detail-' + r.index);
    if (d) details.appendChild(d);
  }
}

// 「主要な列だけ表示」の切り替え
function applyColumnMode() {
  const on = $('only-main') ? $('only-main').checked : true;
  $('results').classList.toggle('main-only', on);
  const gEbay = $('g-ebay');
  const gResult = $('g-result');
  if (gEbay) gEbay.colSpan = on ? 1 : 4;
  if (gResult) gResult.colSpan = on ? 3 : 5;
  for (const id of ['g-yahoo', 'g-mercari', 'g-bookoff']) {
    const th = $(id);
    if (th) th.style.display = on ? 'none' : '';
  }
}

// 一番多い商品名を1行で表す（商品がなければ空）
function topProductHtml(tp, fmt, label) {
  if (!tp) return label ? '' : '-';
  return (label ? '<br><span class="muted" style="font-weight:normal">' + label + '</span>' : '') + esc(tp.title) +
    '<br><span class="muted" style="font-weight:normal">' + tp.count + '件・平均 ' + fmt(tp.avg) + '</span>';
}

function jpCells(s, key) {
  if (!s || !s.loaded) {
    return '<td class="group-jp c-' + key + 'n muted">-</td><td class="group-jp c-' + key + 'min muted">-</td><td class="group-jp c-' + key + 'avg muted">-</td>';
  }
  return '<td class="group-jp c-' + key + 'n">' + s.count + '</td>' +
    '<td class="group-jp c-' + key + 'min">' + yen(s.min) + '</td>' +
    '<td class="group-jp c-' + key + 'avg">' + yen(s.avg) + '</td>';
}

function listHtml(items, fmt, limit) {
  if (!items || items.length === 0) return '<p class="muted">該当なし</p>';
  const rows = items.slice(0, limit || 5).map(x => {
    const title = esc(x.title || '(タイトルなし)');
    const link = x.url ? '<a href="' + esc(x.url) + '" target="_blank" rel="noopener">' + title + '</a>' : title;
    return '<li>' + link + ' <span class="price">' + fmt(x.price) +
      (x.soldAt ? ' <span class="muted">(' + new Date(x.soldAt).toLocaleDateString('ja-JP') + ')</span>' : '') + '</span></li>';
  }).join('');
  return '<ol>' + rows + '</ol>';
}

function jpTopNote(s) {
  if (!s || !s.loaded || !s.topProduct) return '';
  return '<p class="note">一番多い商品: ' + esc(s.topProduct.title) + '（' + s.topProduct.count + '件・平均 ' + yen(s.topProduct.avg) + '）</p>';
}

function renderDetails(result) {
  const wrap = document.createElement('details');
  wrap.className = 'details-block';
  wrap.id = 'detail-' + result.index;

  const ebayItems = result.ebayItems.slice().sort((a, b) => (b.soldAt || 0) - (a.soldAt || 0));
  wrap.innerHTML =
    '<summary>' + esc(result.keyword) + ' の詳細（eBay落札 ' + ebayItems.length + '件・商品名と最安の出品を表示）</summary>' +
    (result.topProduct ? '<p class="note">一番売れている商品: ' + esc(result.topProduct.title) + '（' + result.topProduct.count + '件・平均 ' + usd(result.topProduct.avg) + '）</p>' : '') +
    (result.matchQuery ? '<p class="note">国内サイトでは、上の商品と同じ名前の出品だけを数えています（照合に使った言葉: ' + esc(result.matchQuery) + '）</p>' : '') +
    '<div class="details-cols">' +
      '<div class="details-col"><h4>eBay 落札商品（新しい順・最大50件）</h4>' + listHtml(ebayItems, usd, 50) + '</div>' +
      '<div class="details-col"><h4>ヤフオク（同じ商品の出品）</h4>' + jpTopNote(result.yahoo) +
        (result.yahoo.loaded ? listHtml(result.yahoo.items, yen) : '<p class="muted">未取得</p>') + '</div>' +
      '<div class="details-col"><h4>メルカリ（同じ商品の出品）</h4>' + jpTopNote(result.mercari) +
        (result.mercari.loaded ? listHtml(result.mercari.items, yen) : '<p class="muted">未取得</p>') + '</div>' +
      '<div class="details-col"><h4>ブックオフ（同じ商品の出品）</h4>' + jpTopNote(result.bookoff) +
        (result.bookoff.loaded ? listHtml(result.bookoff.items, yen) : '<p class="muted">未取得</p>') + '</div>' +
    '</div>';
  $('details').appendChild(wrap);
  wrap.style.display = shouldHide(result) ? 'none' : '';
}

// ---------------------------------------------------------------- 調査の実行

function readSettings() {
  const keywords = $('keywords').value.split(/\r?\n/).map(s => s.trim()).filter(Boolean);
  // 重複を除く
  const unique = Array.from(new Set(keywords));
  const minSold = Math.max(1, parseInt($('min-sold').value, 10) || 10);
  const months = Math.min(12, Math.max(1, parseInt($('months').value, 10) || 3));
  const rate = parseFloat($('rate').value);
  const jpEnabled = $('jp-sites').checked;
  const feeRate = Math.max(0, parseFloat($('fee-rate').value) || 0) / 100;
  const fixedFee = Math.max(0, parseFloat($('fixed-fee').value) || 0);
  const targetMargin = Math.max(0, parseFloat($('target-margin').value) || 0) / 100;
  return { keywords: unique, minSold, months, rate, jpEnabled, feeRate, fixedFee, targetMargin };
}

async function researchKeyword(keyword, index, cfg) {
  const result = {
    index, keyword, met: false, capped: false, dateUnknown: false, undated: 0, loginRequired: false,
    topProduct: null,
    ebayLoaded: false, ebayItems: [], ebayStats: { count: 0, min: null, avg: null, items: [] }, ebayMax: null,
    yahoo: { loaded: false, count: 0, min: null, avg: null, items: [], topProduct: null },
    mercari: { loaded: false, count: 0, min: null, avg: null, items: [], topProduct: null },
    bookoff: { loaded: false, count: 0, min: null, avg: null, items: [], topProduct: null },
    jpMin: null, ebayYen: null, productYen: null, diff: null, buyLimit: null, profit: null
  };
  resultMap.set(index, result);

  log('[' + (index + 1) + '] 「' + keyword + '」: eBay の落札済みを取得中...', 'info');
  const ebayRes = await scrapePage(ebaySoldUrl(keyword), extractEbay, 'eBay', [cfg.rate]);
  if (ebayRes.loginRequired) {
    result.ebayLoaded = false;
    result.loginRequired = true;
    log('[' + (index + 1) + '] 「' + keyword + '」: eBay にログインしていないため落札済みを表示できません。Chrome で eBay にログインしてから、もう一度実行してください', 'error');
    renderRow(result);
    updateSummary();
    return result;
  }
  const ebayItems = ebayRes.items || [];
  result.ebayLoaded = true;
  result.ebayItems = ebayItems;

  // 期間内の落札を数える
  const windowDays = cfg.months * 30;
  const now = Date.now();
  const dated = ebayItems.filter(x => x.soldAt != null);
  let inWindow;
  if (dated.length === 0) {
    // 落札日を1件も読めなかったときは、取得できた件数で数える
    result.dateUnknown = true;
    inWindow = ebayItems;
  } else {
    inWindow = dated.filter(x => now - x.soldAt <= windowDays * 86400000);
    result.undated = ebayItems.length - dated.length;
  }
  result.ebayStats = summarize(inWindow);
  // eBay平均(円) は eBay の数値がある行すべてで出す（条件未達の行も出す）
  result.ebayYen = result.ebayStats.avg != null ? result.ebayStats.avg * cfg.rate : null;
  result.topProduct = findTopProduct(inWindow);
  // 比較に使う eBay 側の値は、一番売れている商品の平均（同じ商品どうしを比べるため）
  result.productYen = result.topProduct && result.topProduct.avg != null ? result.topProduct.avg * cfg.rate : null;
  result.capped = ebayItems.length >= 240;
  if (result.ebayStats.count > 0) {
    result.ebayMax = Math.max.apply(null, result.ebayStats.items.map(x => x.price));
  }

  // 期間内の落札のうち、売れ筋かどうかの判定（販売数）
  if (inWindow.length === 0) {
    // 日付は読めたがページ自体に商品がない場合、または eBay の読み取り失敗
    log('[' + (index + 1) + '] 「' + keyword + '」: eBay から落札を読み取れませんでした（0件）', 'error');
  }
  result.met = inWindow.length >= cfg.minSold;
  if (result.met) {
    log('[' + (index + 1) + '] 「' + keyword + '」: eBay の販売数 ' + inWindow.length + '件（条件達成）', 'ok');
  } else {
    log('[' + (index + 1) + '] 「' + keyword + '」: eBay の販売数 ' + inWindow.length + '件（' + cfg.minSold + '件未満のため比較を省略）', 'info');
  }
  renderRow(result);

  if (result.met && cfg.jpEnabled && !state.stop) {
    // 国内サイトはキーワードで探し、その中から eBay の一番売れている商品と同じ商品だけを比べる（指示書 5.8）
    const tokens = productTokens(result.topProduct && result.topProduct.title);
    result.matchQuery = tokens.join(' ');
    if (tokens.length === 0) {
      log('　→ eBay の一番売れている商品名が決まらないため、国内サイトは調べません', 'error');
    } else {
      log('　→ 国内サイトで「' + result.topProduct.title + '」と同じ商品を探します', 'info');
      const targets = [
        ['yahoo', 'ヤフオク', yahooUrl(keyword), extractYahoo],
        ['mercari', 'メルカリ', mercariUrl(keyword), extractMercari],
        ['bookoff', 'ブックオフ', bookoffUrl(keyword), extractBookoff]
      ];
      for (const [key, label, url, extractor] of targets) {
        if (state.stop) break;
        log('　→ ' + label + ' を検索中...', 'info');
        const res = await scrapePage(url, extractor, label);
        const all = summarize(res.items || []);
        const productTitle = result.topProduct && result.topProduct.title;
        const fakes = (res.items || []).filter(it => isFakeProduct(it.title) ||
          (isAccessoryOnly(it.title) && !isAccessoryOnly(productTitle))).length;
        const same = summarize((res.items || []).filter(it => isSameProduct(it.title, tokens, productTitle)));
        result[key] = { loaded: true, count: same.count, min: same.min, avg: same.avg, items: same.items, topProduct: findTopProduct(same.items) };
        result[key].total = all.count;
        result[key].fakes = fakes;
        renderRow(result);
        const fakeNote = fakes ? '（互換品・コピー品・付属品のみ ' + fakes + '件を除く）' : '';
        if (same.count === 0) {
          log('　→ ' + label + ': 同じ商品は見つかりませんでした（キーワードの出品 ' + all.count + '件）' + fakeNote, 'error');
        } else {
          log('　→ ' + label + ': 同じ商品 ' + same.count + '件・最安 ' + yen(same.min) + fakeNote, 'info');
        }
        await sleep(400);
      }
    }
  }

  if (result.met) {
    const mink = [result.yahoo, result.mercari, result.bookoff]
      .filter(s => s.count > 0 && s.min != null).map(s => s.min);
    result.jpMin = mink.length ? Math.min.apply(null, mink) : null;
    result.diff = (result.productYen != null && result.jpMin != null) ? result.productYen - result.jpMin : null;
    result.buyLimit = buyLimitCalc(result.productYen, cfg.feeRate, cfg.fixedFee, cfg.rate, cfg.targetMargin);
    result.profit = (result.buyLimit != null && result.jpMin != null) ? result.buyLimit - result.jpMin : null;
    renderDetails(result);
  }
  renderRow(result);
  updateSummary();
  return result;
}

let allResults = [];
function updateSummary() {
  const total = allResults.length;
  const met = allResults.filter(r => r.met).length;
  let hidden = 0;
  for (const r of allResults) {
    const tr = document.getElementById('row-' + r.index);
    if (tr && tr.style.display === 'none') hidden++;
  }
  $('summary').textContent = total === 0 ? '' :
    total + '件を調査し、条件を満たしたのは ' + met + '件でした。' +
    (hidden ? '絞り込みで ' + hidden + '件を隠しています。' : '') +
    '「差額」は 同じ商品の平均(円) − 最安仕入(円) です。送料は含みません。' +
    '「同じ商品の平均(円)」は、eBay で一番売れている商品の平均落札(USD)を円に直したものです。' +
    '国内サイトはキーワードで探し、その中から eBay の一番売れている商品と同じ名前の出品だけを数えます。' +
    '「最安仕入」は、その同じ商品の最安値です。' +
    '「仕入上限」は eBay平均(円) − eBay手数料 − 固定手数料 − 目標利益 です。この金額以下なら利益が出ます。';
}

async function run() {
  if (state.running) return;
  const cfg = readSettings();
  if (cfg.keywords.length === 0) {
    alert('検索キーワードを1行に1つ入力してください');
    return;
  }
  if (cfg.keywords.length > 30) {
    alert('キーワードは30件までにしてください');
    return;
  }
  if (!isFinite(cfg.rate) || cfg.rate <= 0) {
    alert('為替レートを正しい数値で入力してください');
    return;
  }

  saveSettings();
  state.running = true;
  state.stop = false;
  $('run').disabled = true;
  $('stop').disabled = false;
  $('clear').disabled = true;

  clearResults(false);
  allResults = [];
  log('リサーチを開始します（' + cfg.keywords.length + '件・eBay販売数 ' + cfg.minSold +
    '件以上・期間 ' + cfg.months + 'か月）', 'ok');

  for (let i = 0; i < cfg.keywords.length; i++) {
    if (state.stop) {
      log('停止しました', 'error');
      break;
    }
    try {
      const res = await researchKeyword(cfg.keywords[i], i, cfg);
      allResults.push(res);
      updateSummary();
    } catch (e) {
      log('「' + cfg.keywords[i] + '」の調査中にエラー: ' + ((e && e.message) || e), 'error');
    }
    await sleep(600);
  }

  if (allResults.length) await saveResults(cfg);
  if (!state.stop) log('すべての調査が終わりました（結果を保存しました）', 'ok');
  state.running = false;
  $('run').disabled = false;
  $('stop').disabled = true;
  $('clear').disabled = false;
}

function clearResults(clearLog) {
  $('result-body').innerHTML = '';
  $('details').innerHTML = '';
  $('summary').textContent = '';
  allResults = [];
  resultMap.clear();
  if (clearLog) {
    $('status-log').innerHTML = '';
    if (chrome.storage && chrome.storage.local) {
      chrome.storage.local.remove(SAVE_KEY).catch(() => {});
    }
  }
}

$('result-body').addEventListener('click', async ev => {
  const loginBtn = ev.target.closest('button.login-btn');
  if (loginBtn) {
    try { chrome.tabs.create({ url: 'https://www.ebay.com/' }); } catch (e) { window.open('https://www.ebay.com/', '_blank'); }
    log('eBay を開きました。ログインしてから、もう一度リサーチを実行してください', 'info');
    return;
  }
  const btn = ev.target.closest('button.copy-btn');
  if (!btn) return;
  const r = resultMap.get(parseInt(btn.dataset.index, 10));
  if (!r) return;
  const ok = await copyText(sheetRowText(r));
  btn.textContent = ok ? 'コピー済み' : '失敗';
  log(ok ? '「' + r.keyword + '」の1行をコピーしました。スプレッドシートの「価格調査」A列に貼り付けてください' : 'コピーできませんでした', ok ? 'ok' : 'error');
  setTimeout(() => { btn.textContent = 'コピー'; }, 1500);
});
$('filter-met').addEventListener('change', applyFilters);
$('filter-profit').addEventListener('change', applyFilters);
$('sort').addEventListener('change', applySort);
$('only-main').addEventListener('change', applyColumnMode);

// 入力が変わったら設定を自動で保存する
for (const id of ['keywords', 'min-sold', 'months', 'rate', 'fee-rate', 'fixed-fee', 'target-margin']) {
  $(id).addEventListener('input', scheduleSaveSettings);
}
for (const id of ['jp-sites', 'only-main', 'sort']) {
  $(id).addEventListener('change', scheduleSaveSettings);
}

(async () => {
  await restoreResults();
  await restoreSettings();
  applyColumnMode();
  applySort();
})();

$('run').addEventListener('click', run);
$('stop').addEventListener('click', () => {
  if (!state.running) return;
  state.stop = true;
  log('停止の合図を受け付けました。今の読み取りが終わったら止まります...', 'error');
});
$('clear').addEventListener('click', () => {
  const ok = confirm('表示中の結果と保存した結果を消します。設定は消しません。よろしいですか？');
  if (!ok) return;
  clearResults(true);
});
