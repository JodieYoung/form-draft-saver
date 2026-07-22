/**
 * 表单草稿自动保存 - Background Service Worker
 * 处理插件生命周期事件和存储清理
 */

'use strict';

const STORAGE_KEY_PREFIX = 'form_draft_';
const MAX_DRAFT_AGE_MS = 7 * 24 * 60 * 60 * 1000; // 7天

// ========================= 安装/更新事件 =========================

chrome.runtime.onInstalled.addListener(async ({ reason }) => {
  if (reason === 'install') {
    console.log('[FormDraft] 插件已安装');
    // 首次安装时设置默认配置
    await chrome.storage.local.set({
      _settings: {
        enabled: true,
        autoSave: true,
        saveInterval: 30,  // 秒
        maxAge: 72,        // 小时
      }
    });
  } else if (reason === 'update') {
    console.log('[FormDraft] 插件已更新');
  }
});

// ========================= 定期清理过期草稿 =========================

/**
 * 清理超过7天的旧草稿，防止存储堆积
 */
async function cleanupOldDrafts() {
  try {
    const all = await chrome.storage.local.get(null);
    const keysToRemove = [];
    const now = Date.now();

    for (const [key, value] of Object.entries(all)) {
      if (!key.startsWith(STORAGE_KEY_PREFIX)) continue;
      if (value && value.savedAt && (now - value.savedAt > MAX_DRAFT_AGE_MS)) {
        keysToRemove.push(key);
      }
    }

    if (keysToRemove.length > 0) {
      await chrome.storage.local.remove(keysToRemove);
      console.log(`[FormDraft] 已清理 ${keysToRemove.length} 个过期草稿`);
    }
  } catch (e) {
    console.error('[FormDraft] 清理草稿失败:', e);
  }
}

// 每小时执行一次清理
chrome.alarms.create('cleanupDrafts', { periodInMinutes: 60 });
chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === 'cleanupDrafts') {
    cleanupOldDrafts();
  }
});

// ========================= 消息处理 =========================

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message.action === 'getAllDrafts') {
    getAllDrafts().then(drafts => sendResponse({ drafts }));
    return true;
  }

  if (message.action === 'clearAllDrafts') {
    clearAllDrafts().then(() => sendResponse({ success: true }));
    return true;
  }

  if (message.action === 'getSettings') {
    chrome.storage.local.get('_settings').then(result => {
      sendResponse({ settings: result._settings || {} });
    });
    return true;
  }

  if (message.action === 'saveSettings') {
    chrome.storage.local.set({ _settings: message.settings }).then(() => {
      sendResponse({ success: true });
    });
    return true;
  }
});

/**
 * 从草稿的 data 中提取所有已保存的图片（用于 popup 展示缩略图预览）
 * data 中图片字段的 value 形如 { files: [{ uid, url, name, type, status, _raw }] }
 */
function extractImagesFromDraftData(data) {
  const images = [];
  if (!data) return images;

  for (const value of Object.values(data)) {
    if (value && Array.isArray(value.files) && value.files.length > 0) {
      value.files.forEach(f => {
        if (f && f.url) {
          images.push({ url: f.url, name: f.name || '' });
        }
      });
    }
  }
  return images;
}

/**
 * 获取所有已保存的草稿（用于popup展示）
 */
async function getAllDrafts() {
  const all = await chrome.storage.local.get(null);
  const drafts = [];

  for (const [key, value] of Object.entries(all)) {
    if (!key.startsWith(STORAGE_KEY_PREFIX)) continue;
    if (value && value.data) {
      drafts.push({
        key,
        url: value.url,
        title: value.title,
        savedAt: value.savedAt,
        fieldCount: Object.keys(value.data).length,
        images: extractImagesFromDraftData(value.data),
      });
    }
  }

  // 按保存时间降序排列
  drafts.sort((a, b) => b.savedAt - a.savedAt);
  return drafts;
}

/**
 * 清除所有草稿
 */
async function clearAllDrafts() {
  const all = await chrome.storage.local.get(null);
  const keysToRemove = Object.keys(all).filter(k => k.startsWith(STORAGE_KEY_PREFIX));
  if (keysToRemove.length > 0) {
    await chrome.storage.local.remove(keysToRemove);
  }
}

// 启动时清理一次
cleanupOldDrafts();
