// 選択テキストが変わるたびに storage に保存
document.addEventListener('selectionchange', () => {
  const text = window.getSelection().toString().trim();
  chrome.storage.local.set({ selectedText: text });
});
