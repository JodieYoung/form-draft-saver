/**
 * 表单草稿自动保存 - Popup Script
 */

'use strict';

// ========================= DOM 引用 =========================
const toggleEnabled = document.getElementById('toggleEnabled');
const statusCard = document.getElementById('currentPageStatus');
const statusIcon = document.getElementById('statusIcon');
const statusMain = document.getElementById('statusMain');
const statusSub = document.getElementById('statusSub');
const currentPageActions = document.getElementById('currentPageActions');
const btnSaveNow = document.getElementById('btnSaveNow');
const btnRestore = document.getElementById('btnRestore');
const btnClearCurrent = document.getElementById('btnClearCurrent');
const btnClearAll = document.getElementById('btnClearAll');
const draftList = document.getElementById('draftList');

// ========================= 初始化 =========================

async function init() {
  // 加载设置
  const { settings } = await sendBgMessage({ action: 'getSettings' });
  if (settings && typeof settings.enabled !== 'undefined') {
    toggleEnabled.checked = settings.enabled;
  }

  // 加载当前页面草稿信息
  await loadCurrentPageStatus();

  // 加载所有草稿列表
  await loadAllDrafts();
}

// ========================= 当前页面状态 =========================

async function loadCurrentPageStatus() {
  try {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (!tab || !tab.url) {
      setStatus('warning', '⚠️', '无法获取当前页面', '');
      return;
    }

    // 检查是否是支持的页面
    const supportedPatterns = [
      /kuaida\.sankuai\.com/,
    ];
    const isSupported = supportedPatterns.some(p => p.test(tab.url)) ||
      tab.url.startsWith('http');  // 支持所有 http/https 页面

    if (!isSupported) {
      setStatus('inactive', '🚫', '此页面不支持', tab.url);
      return;
    }

    // 向content script查询草稿信息
    let draft = null;
    try {
      const response = await chrome.tabs.sendMessage(tab.id, { action: 'getDraftInfo' });
      draft = response && response.draft;
    } catch (e) {
      // content script 未注入（可能是非web页面或扩展页面）
      setStatus('inactive', '⚠️', '此页面暂不支持', '请刷新页面后重试');
      return;
    }

    if (draft && draft.data && Object.keys(draft.data).length > 0) {
      const savedTime = formatTime(draft.savedAt);
      const fieldCount = Object.keys(draft.data).length;
      setStatus('has-draft', '✅', `已保存 ${fieldCount} 个字段`, `上次保存：${savedTime}`);
    } else {
      setStatus('no-draft', '📝', '暂无草稿', '开始填写后将自动保存');
    }

    currentPageActions.style.display = 'flex';
  } catch (e) {
    console.error('[FormDraft Popup] 加载状态失败:', e);
    setStatus('error', '❌', '加载失败', e.message);
  }
}

function setStatus(type, icon, main, sub) {
  statusCard.className = `status-card status-${type}`;
  statusIcon.textContent = icon;
  statusMain.textContent = main;
  statusSub.textContent = sub;
}

// ========================= 草稿列表 =========================

async function loadAllDrafts() {
  const { drafts } = await sendBgMessage({ action: 'getAllDrafts' });

  if (!drafts || drafts.length === 0) {
    draftList.innerHTML = `
      <div class="empty-state">
        <div class="empty-icon">📭</div>
        <div class="empty-text">暂无保存的草稿</div>
      </div>
    `;
    return;
  }

  draftList.innerHTML = '';
  drafts.forEach(draft => {
    const item = createDraftItem(draft);
    draftList.appendChild(item);
  });
}

function createDraftItem(draft) {
  const div = document.createElement('div');
  div.className = 'draft-item';

  const title = draft.title || getDisplayUrl(draft.url);
  const savedTime = formatTime(draft.savedAt);
  const fieldCount = draft.fieldCount || 0;
  const images = Array.isArray(draft.images) ? draft.images : [];

  div.innerHTML = `
    <div class="draft-item-row">
      <div class="draft-item-main">
        <div class="draft-item-title" title="${escapeHtml(draft.url)}">${escapeHtml(title)}</div>
        <div class="draft-item-meta">
          <span class="draft-badge">${fieldCount} 个字段</span>
          ${images.length > 0 ? `<span class="draft-badge draft-badge-image">🖼️ ${images.length} 张图片</span>` : ''}
          <span class="draft-time">${savedTime}</span>
        </div>
      </div>
      <div class="draft-item-actions">
        <button class="btn-icon" title="打开页面" data-action="open" data-url="${escapeHtml(draft.url)}">🔗</button>
        <button class="btn-icon btn-icon-danger" title="删除草稿" data-action="delete" data-key="${escapeHtml(draft.key)}">🗑️</button>
      </div>
    </div>
    ${images.length > 0 ? `
    <div class="draft-item-images">
      ${images.slice(0, 6).map(img => `
        <a href="${escapeHtml(img.url)}" target="_blank" class="draft-img-thumb-link" title="${escapeHtml(img.name || '图片')}">
          <img src="${escapeHtml(img.url)}" alt="${escapeHtml(img.name || '')}" class="draft-img-thumb" loading="lazy" onerror="this.parentElement.style.display='none'">
        </a>
      `).join('')}
      ${images.length > 6 ? `<span class="draft-img-more">+${images.length - 6}</span>` : ''}
    </div>` : ''}
  `;

  div.querySelector('[data-action="open"]').addEventListener('click', () => {
    chrome.tabs.create({ url: draft.url });
  });

  div.querySelector('[data-action="delete"]').addEventListener('click', async () => {
    await chrome.storage.local.remove(draft.key);
    div.classList.add('draft-item-removing');
    setTimeout(() => {
      div.remove();
      checkEmptyList();
    }, 300);
  });

  return div;
}

function checkEmptyList() {
  if (draftList.children.length === 0) {
    draftList.innerHTML = `
      <div class="empty-state">
        <div class="empty-icon">📭</div>
        <div class="empty-text">暂无保存的草稿</div>
      </div>
    `;
  }
}

// ========================= 按钮事件 =========================

btnSaveNow.addEventListener('click', async () => {
  btnSaveNow.disabled = true;
  btnSaveNow.innerHTML = '<span>⏳</span> 保存中...';
  try {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    await chrome.tabs.sendMessage(tab.id, { action: 'saveDraft' });
    btnSaveNow.innerHTML = '<span>✅</span> 已保存';
    setTimeout(() => {
      btnSaveNow.innerHTML = '<span>💾</span> 立即保存';
      btnSaveNow.disabled = false;
      loadCurrentPageStatus();
      loadAllDrafts();
    }, 1500);
  } catch (e) {
    btnSaveNow.innerHTML = '<span>❌</span> 失败';
    setTimeout(() => {
      btnSaveNow.innerHTML = '<span>💾</span> 立即保存';
      btnSaveNow.disabled = false;
    }, 1500);
  }
});

btnRestore.addEventListener('click', async () => {
  btnRestore.disabled = true;
  btnRestore.innerHTML = '<span>⏳</span> 恢复中...';
  try {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    const response = await chrome.tabs.sendMessage(tab.id, { action: 'restoreDraft' });
    if (response && response.success) {
      btnRestore.innerHTML = '<span>✅</span> 已恢复';
    } else {
      btnRestore.innerHTML = '<span>⚠️</span> 无草稿';
    }
  } catch (e) {
    btnRestore.innerHTML = '<span>❌</span> 失败';
  }
  setTimeout(() => {
    btnRestore.innerHTML = '<span>🔄</span> 恢复草稿';
    btnRestore.disabled = false;
  }, 1500);
});

btnClearCurrent.addEventListener('click', async () => {
  if (!confirm('确认清除当前页面的草稿？')) return;
  try {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    await chrome.tabs.sendMessage(tab.id, { action: 'clearDraft' });
    await loadCurrentPageStatus();
    await loadAllDrafts();
  } catch (e) {
    console.error(e);
  }
});

btnClearAll.addEventListener('click', async () => {
  if (!confirm('确认清除所有页面的草稿？此操作不可撤销。')) return;
  await sendBgMessage({ action: 'clearAllDrafts' });
  await loadCurrentPageStatus();
  await loadAllDrafts();
});

toggleEnabled.addEventListener('change', async () => {
  const { settings } = await sendBgMessage({ action: 'getSettings' });
  const newSettings = Object.assign({}, settings, { enabled: toggleEnabled.checked });
  await sendBgMessage({ action: 'saveSettings', settings: newSettings });
});

// ========================= 工具函数 =========================

function sendBgMessage(message) {
  return new Promise((resolve) => {
    chrome.runtime.sendMessage(message, (response) => {
      resolve(response || {});
    });
  });
}

function formatTime(timestamp) {
  if (!timestamp) return '';
  const d = new Date(timestamp);
  const now = new Date();
  const diffMs = now - d;
  const diffMins = Math.floor(diffMs / 60000);
  const diffHours = Math.floor(diffMs / 3600000);
  const diffDays = Math.floor(diffMs / 86400000);

  if (diffMins < 1) return '刚刚';
  if (diffMins < 60) return `${diffMins} 分钟前`;
  if (diffHours < 24) return `${diffHours} 小时前`;
  if (diffDays < 7) return `${diffDays} 天前`;

  const month = (d.getMonth() + 1).toString().padStart(2, '0');
  const day = d.getDate().toString().padStart(2, '0');
  const hour = d.getHours().toString().padStart(2, '0');
  const min = d.getMinutes().toString().padStart(2, '0');
  return `${month}-${day} ${hour}:${min}`;
}

function getDisplayUrl(url) {
  try {
    const u = new URL(url);
    return u.hostname + u.pathname.slice(0, 30);
  } catch {
    return url.slice(0, 40);
  }
}

function escapeHtml(str) {
  if (!str) return '';
  return str.replace(/&/g, '&amp;')
            .replace(/</g, '&lt;')
            .replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;');
}

// 启动
init();
