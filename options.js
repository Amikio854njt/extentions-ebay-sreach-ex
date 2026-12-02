const siteList = document.getElementById('site-list');
const newNameInput = document.getElementById('new-name');
const newUrlInput = document.getElementById('new-url');
const newSoldUrlInput = document.getElementById('new-sold-url');
const newDefaultInput = document.getElementById('new-default');
const addBtn = document.getElementById('add-btn');
const message = document.getElementById('message');

// 一覧の編集対象フィールド（順番がそのまま列順になる）
const EDIT_FIELDS = [
  { key: 'name', placeholder: '' },
  { key: 'url', placeholder: 'https://.../%s' },
  { key: 'soldUrl', placeholder: '（任意）' }
];

const getSites = async () => (await chrome.storage.sync.get('sites')).sites || [];

// 入力チェック（一覧の編集と追加フォームで共用）。問題なければ空文字を返す
function validationError(field, value) {
  if (field === 'name') return value ? '' : '表示名を入力してください';
  if (field === 'url') {
    if (!value) return '検索URLを入力してください';
    return value.includes('%s') ? '' : '検索URL に %s を含めてください';
  }
  if (field === 'soldUrl') {
    return !value || value.includes('%s') ? '' : '相場URL に %s を含めてください';
  }
  return '';
}

async function render() {
  const sites = await loadSites();
  siteList.innerHTML = '';

  sites.forEach((site, i) => {
    const tr = document.createElement('tr');
    tr.innerHTML =
      '<td><input type="checkbox" class="toggle-default" data-i="' + i + '"' +
      (site.defaultChecked ? ' checked' : '') + '></td>' +
      EDIT_FIELDS.map(f =>
        '<td><input type="text" class="edit-field" data-i="' + i + '" data-field="' + f.key + '"' +
        ' placeholder="' + escapeHtml(f.placeholder) + '"' +
        ' value="' + escapeHtml(site[f.key] || '') + '"></td>'
      ).join('') +
      '<td><button class="delete-btn" data-i="' + i + '">削除</button></td>';
    siteList.appendChild(tr);
  });

  document.querySelectorAll('.toggle-default').forEach(el => {
    el.addEventListener('change', async (e) => {
      const sites = await getSites();
      const site = sites[Number(e.target.dataset.i)];
      if (!site) return;
      site.defaultChecked = e.target.checked;
      await chrome.storage.sync.set({ sites });
    });
  });

  document.querySelectorAll('.edit-field').forEach(el => {
    el.addEventListener('change', async (e) => {
      const field = e.target.dataset.field;
      const value = e.target.value.trim();
      const error = validationError(field, value);
      if (error) {
        showMsg(error, 'error');
        render(); // 保存済みの値に戻す
        return;
      }
      const sites = await getSites();
      const site = sites[Number(e.target.dataset.i)];
      if (!site) return;
      site[field] = value;
      await chrome.storage.sync.set({ sites });
      showMsg('保存しました', 'success');
    });
  });

  document.querySelectorAll('.delete-btn').forEach(el => {
    el.addEventListener('click', async (e) => {
      const sites = await getSites();
      const i = Number(e.target.dataset.i);
      if (!sites[i]) return;
      sites.splice(i, 1);
      await chrome.storage.sync.set({ sites });
      render();
      showMsg('削除しました', 'success');
    });
  });
}

addBtn.addEventListener('click', async () => {
  const name = newNameInput.value.trim();
  const url = newUrlInput.value.trim();
  const soldUrl = newSoldUrlInput.value.trim();

  const error = validationError('name', name) ||
    validationError('url', url) ||
    validationError('soldUrl', soldUrl);
  if (error) {
    showMsg(error, 'error');
    return;
  }

  const sites = await loadSites();
  const site = {
    id: 'custom-' + Date.now(),
    name,
    url,
    defaultChecked: newDefaultInput.checked
  };
  if (soldUrl) site.soldUrl = soldUrl;
  sites.push(site);
  await chrome.storage.sync.set({ sites });

  newNameInput.value = '';
  newUrlInput.value = '';
  newSoldUrlInput.value = '';
  render();
  showMsg('追加しました', 'success');
});

function showMsg(text, type) {
  message.textContent = text;
  message.className = type;
  setTimeout(() => { message.textContent = ''; }, 2000);
}

render();
