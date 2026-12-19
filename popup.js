// 初期化
let currentMode = 'search';

// キーワードの取得元ごとの案内文と表示クラス
const SOURCE_STATUS = {
  tab:     { message: '', cls: 'status' },
  storage: { message: 'このページでは選択を直接読み取れないため、最後に選択したテキストを表示しています。', cls: 'status' },
  empty:   { message: 'ページ上でテキストが選択されていません。選択してからアイコンをクリックしてください。', cls: 'status' },
  none:    { message: 'このページでは選択を読み取れませんでした（PDF・chrome:// など）。テキストを選択し直すか、通常のWebページでお試しください。', cls: 'status warn' }
};

async function init() {
  const sites = await loadSites();

  const stored = await chrome.storage.local.get('selectedText');
  const { text, source } = await resolveKeyword(stored ? stored.selectedText : '');
  const keywordEl = document.getElementById('keyword');
  const statusEl = document.getElementById('text-status');

  keywordEl.value = text;
  const status = SOURCE_STATUS[source] || SOURCE_STATUS.tab;
  statusEl.textContent = status.message;
  statusEl.className = status.cls;

  // 開いた直後に入力できるよう、キーワード欄にフォーカスして全選択する
  keywordEl.focus();
  keywordEl.select();

  // サイト一覧を描画
  const listEl = document.getElementById('sites-list');
  listEl.innerHTML = '';
  sites.forEach(site => {
    const label = document.createElement('label');
    label.className = 'site-item';
    label.dataset.id = site.id;
    label.innerHTML =
      '<input type="checkbox" data-id="' + escapeHtml(site.id) + '"' +
      (site.defaultChecked ? ' checked' : '') + '>' +
      '<span class="site-name">' + escapeHtml(site.name) + '</span>';
    if (!site.soldUrl) {
      label.title = '相場URLが未設定です（設定画面で追加できます）';
    }
    listEl.appendChild(label);
  });

  // 検索モード切替
  document.querySelectorAll('#mode-switch button').forEach(btn => {
    btn.addEventListener('click', () => setMode(btn.dataset.mode, sites));
  });
  setMode('search', sites);

  // チェックの変更をボタンの件数表示に反映する
  listEl.addEventListener('change', () => updateSearchLabel(sites));

  // 一括操作ボタン
  document.getElementById('select-all').addEventListener('click', () => {
    setAllChecked(true);
    updateSearchLabel(sites);
  });
  document.getElementById('select-none').addEventListener('click', () => {
    setAllChecked(false);
    updateSearchLabel(sites);
  });
  document.getElementById('select-default').addEventListener('click', () => {
    document.querySelectorAll('#sites-list input[type="checkbox"]').forEach(cb => {
      const site = sites.find(s => s.id === cb.dataset.id);
      cb.checked = !!(site && site.defaultChecked);
    });
    updateSearchLabel(sites);
  });

  // 検索実行（ボタンのクリックと、キーワード欄の Enter の両方から呼ぶ）
  const runSearch = async () => {
    const keyword = normalizeKeyword(keywordEl.value);
    if (!keyword) {
      alert('検索キーワードを入力してください');
      return;
    }

    const checkedIds = Array.from(
      document.querySelectorAll('#sites-list input[type="checkbox"]:checked')
    ).map(cb => cb.dataset.id);
    if (checkedIds.length === 0) {
      alert('検索サイトを選択してください');
      return;
    }

    const useSold = currentMode === 'sold';
    const templates = [];
    const skipped = [];
    checkedIds.forEach(id => {
      const site = sites.find(s => s.id === id);
      if (!site) return;
      const template = useSold ? site.soldUrl : site.url;
      if (template) templates.push(template);
      else skipped.push(site.name);
    });

    if (templates.length === 0) {
      alert('選択したサイトに相場URLが設定されていません。設定画面で相場URLを追加してください。');
      return;
    }

    // 元のタブの右隣に、開いた順に並ぶよう index をずらして作る
    const encoded = encodeURIComponent(keyword);
    const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
    const origin = tabs && tabs[0];
    templates.forEach((template, i) => {
      const opts = { url: template.replace('%s', encoded), active: false };
      if (origin && typeof origin.index === 'number') {
        opts.index = origin.index + 1 + i;
        opts.windowId = origin.windowId;
      }
      if (origin && origin.id != null) opts.openerTabId = origin.id;
      chrome.tabs.create(opts);
    });

    if (skipped.length > 0) {
      alert('相場URLが未設定のため検索しませんでした:\n' + skipped.join('、') +
        '\n（設定画面で相場URLを追加できます）');
    }
    window.close();
  };
  document.getElementById('search-btn').addEventListener('click', runSearch);

  // Enter でも検索。日本語入力の変換確定の Enter（isComposing / keyCode 229）は無視する
  keywordEl.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter' || e.isComposing || e.keyCode === 229) return;
    e.preventDefault();
    runSearch();
  });

  // eBay 自動リサーチ画面を開く
  document.getElementById('open-research').addEventListener('click', () => {
    chrome.tabs.create({ url: chrome.runtime.getURL('research.html') });
    window.close();
  });

  // 設定画面を開く
  document.getElementById('open-options').addEventListener('click', () => {
    chrome.runtime.openOptionsPage();
    window.close();
  });
}

// 検索モードを切り替え、相場URLを持たないサイトを控えめに表示する
function setMode(mode, sites) {
  currentMode = mode === 'sold' ? 'sold' : 'search';
  const isSold = currentMode === 'sold';

  document.querySelectorAll('#mode-switch button').forEach(btn => {
    btn.classList.toggle('active', btn.dataset.mode === currentMode);
  });

  document.querySelectorAll('#sites-list .site-item').forEach(item => {
    const site = sites.find(s => s.id === item.dataset.id);
    item.classList.toggle('unsupported', isSold && !!site && !site.soldUrl);
  });

  const noteEl = document.getElementById('mode-note');
  noteEl.textContent = isSold
    ? '落札済み・Soldのみで検索します（相場URL設定済み: ' +
      sites.filter(s => s.soldUrl).length + ' / ' + sites.length + ' サイト）'
    : '';
  noteEl.className = isSold ? 'status warn' : 'status';

  updateSearchLabel(sites);
}

// 検索ボタンに、いま検索されるサイト数を表示する（相場モードでは相場URLがあるサイトだけを数える）
function updateSearchLabel(sites) {
  const count = Array.from(
    document.querySelectorAll('#sites-list input[type="checkbox"]:checked')
  ).filter(cb => {
    const site = sites.find(s => s.id === cb.dataset.id);
    return site && (currentMode === 'sold' ? site.soldUrl : site.url);
  }).length;

  document.getElementById('search-btn').textContent =
    count > 0 ? '🚀 ' + count + 'サイトで検索' : '🚀 選択サイトで検索';
}

// キーワードの正規化：改行・タブ・全角/非改行スペース・ゼロ幅文字を空白1つに畳む
function normalizeKeyword(raw) {
  if (raw == null) return '';
  return String(raw)
    .replace(/[\u200B-\u200D\uFEFF]/g, '')   // ゼロ幅スペース等は削除
    .replace(/[\u00A0\u3000]/g, ' ')         // 非改行スペース・全角スペース
    .replace(/[\r\n\t\f\v]+/g, ' ')          // 改行・タブ
    .replace(/\s+/g, ' ')                    // 連続空白を1つに
    .trim();
}

// アクティブタブの選択テキストを返す。読み取れないページでは null
async function readSelectionFromActiveTab() {
  try {
    const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
    const tab = tabs && tabs[0];
    if (!tab || tab.id == null) return null;

    const results = await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      func: () => {
        const el = document.activeElement;
        if (el && /^(INPUT|TEXTAREA)$/.test(el.tagName)) {
          try {
            const start = el.selectionStart;
            const end = el.selectionEnd;
            if (typeof start === 'number' && typeof end === 'number' && end > start) {
              return el.value.slice(start, end);
            }
          } catch (e) {
            // 数値入力など selectionStart を持たない要素は無視
          }
        }
        const sel = window.getSelection();
        return sel ? sel.toString() : '';
      }
    });
    const result = results && results[0];
    if (!result) return null;
    return result.result || '';
  } catch (e) {
    // chrome:// ページ・PDFビューア・権限のないページなど
    return null;
  }
}

// 直接取得 → だめなら保存済みテキスト、の順でキーワードを決める
async function resolveKeyword(storedRaw) {
  const fromTab = await readSelectionFromActiveTab();
  if (fromTab === null) {
    const text = normalizeKeyword(storedRaw);
    return { text, source: text ? 'storage' : 'none' };
  }
  const text = normalizeKeyword(fromTab);
  if (!text) return { text: '', source: 'empty' };
  // 次回フォールバックしたときのために最新の選択を保存
  await chrome.storage.local.set({ selectedText: text });
  return { text, source: 'tab' };
}

function setAllChecked(checked) {
  document.querySelectorAll('#sites-list input[type="checkbox"]').forEach(cb => {
    cb.checked = checked;
  });
}

init();
