// デフォルトのサイト一覧（popup.js / options.js で共用）
// url     : 通常検索URL（%s にキーワードが入る）
// soldUrl : 相場確認用URL（落札済み・Sold のみ）。無いサイトは相場モードで対象外になる
const DEFAULT_SITES = [
  { id: 'yahoo',     name: 'ヤフオク',  url: 'https://auctions.yahoo.co.jp/search/search?p=%s',
    soldUrl: 'https://auctions.yahoo.co.jp/closedsearch/closedsearch?p=%s', defaultChecked: true },
  { id: 'mercari',   name: 'メルカリ',  url: 'https://www.mercari.com/jp/search/?keyword=%s',
    soldUrl: 'https://www.mercari.com/jp/search/?keyword=%s&status=sold_out', defaultChecked: true },
  { id: 'rakuma',    name: 'ラクマ',    url: 'https://fril.jp/s?query=%s',
    soldUrl: 'https://fril.jp/s?query=%s&transaction=closed', defaultChecked: true },
  { id: 'ebay-us',   name: 'eBay US',   url: 'https://www.ebay.com/sch/i.html?_nkw=%s',
    soldUrl: 'https://www.ebay.com/sch/i.html?_nkw=%s&LH_Sold=1&LH_Complete=1', defaultChecked: true },
  { id: 'ebay-uk',   name: 'eBay UK',   url: 'https://www.ebay.co.uk/sch/i.html?_nkw=%s',
    soldUrl: 'https://www.ebay.co.uk/sch/i.html?_nkw=%s&LH_Sold=1&LH_Complete=1', defaultChecked: false },
  { id: 'ebay-au',   name: 'eBay AU',   url: 'https://www.ebay.com.au/sch/i.html?_nkw=%s',
    soldUrl: 'https://www.ebay.com.au/sch/i.html?_nkw=%s&LH_Sold=1&LH_Complete=1', defaultChecked: false },
  { id: 'amazon-us', name: 'Amazon US', url: 'https://www.amazon.com/s?k=%s', defaultChecked: true },
  { id: 'amazon-uk', name: 'Amazon UK', url: 'https://www.amazon.co.uk/s?k=%s', defaultChecked: false },
  { id: 'amazon-au', name: 'Amazon AU', url: 'https://www.amazon.com.au/s?k=%s', defaultChecked: false }
];

// 保存済みのサイト一覧を取得し、未初期化ならデフォルトを保存して返す
async function loadSites() {
  const data = await chrome.storage.sync.get('sites');
  if (!data.sites || !Array.isArray(data.sites) || data.sites.length === 0) {
    const defaults = DEFAULT_SITES.map(s => ({ ...s }));
    await chrome.storage.sync.set({ sites: defaults });
    return defaults;
  }

  // 旧バージョンで保存されたデータに相場URLを補完する
  let migrated = false;
  const sites = data.sites.map(site => {
    if (site.soldUrl !== undefined) return site;
    const def = DEFAULT_SITES.find(d => d.id === site.id);
    if (!def || !def.soldUrl) return site;
    migrated = true;
    return { ...site, soldUrl: def.soldUrl };
  });
  if (migrated) {
    await chrome.storage.sync.set({ sites });
  }
  return sites;
}

function escapeHtml(str) {
  return String(str).replace(/[&<>"']/g, c => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
  }[c]));
}
