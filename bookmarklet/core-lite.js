/**
 * 表单草稿自动保存 - Bookmarklet 精简版（兼容性优先）
 * 适用于对书签 URL 长度有限制的浏览器（如部分国产浏览器、微信内置浏览器等）
 *
 * 精简策略：
 *  - 保留：文本框/文本域、Radio 单选、Checkbox、日期选择器、子表单行数 —— 这些是纯 DOM 操作，稳定可靠
 *  - 简化：多选/单选 Picker（人员、关联记录等）、图片上传 —— 不做自动化模拟点击恢复，
 *    改为保存后在恢复时以"提示卡片"形式展示原选中内容，用户手动点几下即可，
 *    避免了大量选择器兼容代码，体积从 3万+ 字符降到几千字符
 */

(function () {
  'use strict';
  const NS = 'FDBM';
  if (window[NS] && window[NS].__loaded__) return window[NS];

  const PREFIX = 'fdbm_draft_';
  const MAX_AGE = 7 * 24 * 3600 * 1000;
  const VALID_MS = 72 * 3600 * 1000;

  function pad(n) { return String(n).padStart(2, '0'); }

  function draftKey() {
    const url = new URL(location.href);
    const keep = ['procInstId', 'taskId', 'id', 'formId', 'instId'];
    const p = new URLSearchParams();
    keep.forEach(k => { if (url.searchParams.has(k)) p.set(k, url.searchParams.get(k)); });
    const raw = url.origin + url.pathname + (p.toString() ? '?' + p.toString() : '');
    try { return PREFIX + btoa(unescape(encodeURIComponent(raw))); }
    catch (e) { return PREFIX + raw.replace(/[^a-z0-9]/gi, '_').slice(0, 100); }
  }

  const Store = {
    get(k) { try { const r = localStorage.getItem(k); return r ? JSON.parse(r) : null; } catch (e) { return null; } },
    set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); return true; } catch (e) { return false; } },
    remove(k) { try { localStorage.removeItem(k); } catch (e) {} },
    cleanup() {
      try {
        const now = Date.now();
        for (let i = localStorage.length - 1; i >= 0; i--) {
          const k = localStorage.key(i);
          if (!k || !k.startsWith(PREFIX)) continue;
          const v = Store.get(k);
          if (!v || !v.savedAt || now - v.savedAt > MAX_AGE) localStorage.removeItem(k);
        }
      } catch (e) {}
    }
  };

  function setVal(el, v) {
    try {
      const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
      const desc = Object.getOwnPropertyDescriptor(proto, 'value');
      if (desc && desc.set) { desc.set.call(el, v); return; }
    } catch (e) {}
    el.value = v;
  }
  function fireChange(el) { ['input', 'change'].forEach(t => el.dispatchEvent(new Event(t, { bubbles: true }))); }

  function getText(el) {
    if (!el) return '';
    const t = (typeof el.innerText === 'string') ? el.innerText : el.textContent;
    return (t || '').trim();
  }

  function fieldTitle(item) {
    const t = item.querySelector('.jm-form-label-title, .form-label, label, [class*="label-title"]');
    return t ? getText(t) : null;
  }

  // ========================= 扫描字段（精简版） =========================

  function scanFields() {
    const fields = []; const covered = new Set();

    document.querySelectorAll('.jm-form-item, .form-item').forEach((item, idx) => {
      if (item.closest('.jm-sub-form-row, .jm-table-row, .jm-sub-form-item')) return;
      const title = fieldTitle(item) || ('idx' + idx);

      // Radio
      const radioGroup = item.querySelector('.mtd-prime-radio-group, .jmselect-radio-group, [role="radiogroup"]');
      if (radioGroup) {
        const inputs = Array.from(radioGroup.querySelectorAll('input[type="radio"]'));
        inputs.forEach(r => covered.add(r));
        if (inputs.length) {
          fields.push({
            key: 'radio:' + title, type: 'radio', item,
            get() {
              const c = radioGroup.querySelector('input:checked');
              if (!c) return null;
              const lbl = c.closest('label');
              return lbl ? getText(lbl) : c.value;
            },
            set(val) {
              if (!val) return false;
              let found = false;
              radioGroup.querySelectorAll('label').forEach(lbl => {
                if (getText(lbl) === val) {
                  const ri = lbl.querySelector('input[type="radio"]');
                  if (ri && !ri.checked) lbl.click();
                  found = true;
                }
              });
              return found;
            }
          });
          return;
        }
      }

      // 日期
      const dateInput = item.querySelector('.mtd-prime-date-picker input, input[placeholder*="日期"], input[placeholder*="时间"]');
      if (dateInput) {
        covered.add(dateInput);
        fields.push({
          key: 'date:' + title, type: 'date', item,
          get: () => dateInput.value || null,
          set(val) {
            if (!val || dateInput.value === val) return;
            dateInput.focus(); setVal(dateInput, val); fireChange(dateInput);
            setTimeout(() => { dateInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })); dateInput.blur(); }, 100);
          }
        });
        return;
      }

      // Picker（多选/单选）—— 只读记录，恢复时提示，不自动点击
      const pickerEl = item.querySelector('.mtd-prime-select, .jm-select, [class*="picker"]');
      if (pickerEl) {
        const getTags = () => {
          const tagEls = pickerEl.querySelectorAll('[class*="select-value"], [class*="tag-item"], [class*="selected"]');
          const tags = [];
          tagEls.forEach(t => {
            const clone = t.cloneNode(true);
            clone.querySelectorAll('[class*="close"], [class*="delete"], i').forEach(e => e.remove());
            const text = getText(clone); if (text) tags.push(text);
          });
          return tags;
        };
        fields.push({
          key: 'picker:' + title, type: 'picker', item,
          get() { const tags = getTags(); return tags.length ? tags.join('、') : null; },
          set() { return 'hint'; } // 精简版不自动恢复 picker，仅提示
        });
        return;
      }

      // 图片上传 —— 只提示不自动恢复
      const uploadEl = item.querySelector('.JMUpload, .form-ui-upload, [class*="upload"]');
      if (uploadEl) {
        const getImgs = () => Array.from(uploadEl.querySelectorAll('img[src]:not([src=""])')).map(i => i.src);
        fields.push({
          key: 'image:' + title, type: 'image', item,
          get() { const imgs = getImgs(); return imgs.length ? imgs : null; },
          set() { return 'hint'; }
        });
        return;
      }

      // Checkbox（单个，非表格内）
      const cb = item.querySelector('input[type="checkbox"]');
      if (cb && !covered.has(cb)) {
        covered.add(cb);
        fields.push({
          key: 'checkbox:' + title, type: 'checkbox', item,
          get: () => cb.checked ? true : null,
          set(v) { if (cb.checked !== !!v) { cb.click(); fireChange(cb); } }
        });
        return;
      }

      // 文本框/文本域
      item.querySelectorAll('input:not([type="radio"]):not([type="checkbox"]):not([type="file"]):not([type="hidden"]), textarea').forEach((input, i) => {
        if (covered.has(input) || input.disabled || input.readOnly) return;
        covered.add(input);
        const key = 'text:' + title + (i > 0 ? ':' + i : '');
        fields.push({
          key, type: 'text', item,
          get: () => input.value || null,
          set(v) { if (!v || input.value === v) return; setVal(input, v); fireChange(input); }
        });
      });
    });

    // 兜底：未覆盖的独立 input
    document.querySelectorAll('input:not([type="radio"]):not([type="checkbox"]):not([type="file"]):not([type="hidden"]):not([type="submit"]):not([type="button"]), textarea').forEach((el, i) => {
      if (covered.has(el) || el.disabled || el.readOnly) return;
      const ph = el.placeholder || el.name || el.id || ('input' + i);
      fields.push({
        key: 'fallback:' + ph, type: 'text',
        get: () => el.value || null,
        set(v) { if (!v || el.value === v) return; setVal(el, v); fireChange(el); }
      });
    });

    return fields;
  }

  function collectData() {
    const data = {};
    scanFields().forEach(f => {
      try { const v = f.get(); if (v !== null && v !== undefined && v !== '') data[f.key] = v; } catch (e) {}
    });
    return data;
  }

  // ========================= UI =========================

  function ensureStyle() {
    if (document.getElementById('fdbm-style')) return;
    const s = document.createElement('style');
    s.id = 'fdbm-style';
    s.textContent = '#fdbm-toast{position:fixed;top:20px;left:50%;transform:translateX(-50%) translateY(-20px);padding:11px 20px;border-radius:10px;font:500 13px/1.4 -apple-system,sans-serif;color:#fff;box-shadow:0 6px 24px rgba(0,0,0,.25);z-index:2147483647;opacity:0;transition:.3s;max-width:88vw;text-align:center}#fdbm-toast.show{opacity:1;transform:translateX(-50%) translateY(0)}#fdbm-toast.success{background:#16a34a}#fdbm-toast.info{background:#2563eb}#fdbm-toast.warning{background:#d97706}#fdbm-toast.error{background:#dc2626}#fdbm-bar{position:fixed;left:12px;right:12px;bottom:12px;z-index:2147483646;background:#fff;border:1px solid #e5e7eb;border-radius:14px;box-shadow:0 8px 28px rgba(0,0,0,.18);font:13px/1.5 -apple-system,sans-serif;padding:12px 14px;color:#374151}#fdbm-bar .row{display:flex;align-items:center;gap:10px}#fdbm-bar button{border:none;border-radius:8px;padding:8px 14px;font-size:13px;font-weight:600;cursor:pointer}#fdbm-bar .p{background:#2563eb;color:#fff}#fdbm-bar .g{background:#f3f4f6;color:#6b7280}';
    document.head.appendChild(s);
  }

  function toast(msg, type) {
    ensureStyle();
    const old = document.getElementById('fdbm-toast'); if (old) old.remove();
    const t = document.createElement('div'); t.id = 'fdbm-toast'; t.className = type || 'info'; t.textContent = msg;
    document.body.appendChild(t);
    requestAnimationFrame(() => t.classList.add('show'));
    setTimeout(() => { t.classList.remove('show'); setTimeout(() => t.remove(), 350); }, 3000);
  }

  function bar(html) {
    ensureStyle();
    const old = document.getElementById('fdbm-bar'); if (old) old.remove();
    const b = document.createElement('div'); b.id = 'fdbm-bar'; b.innerHTML = html;
    document.body.appendChild(b);
    return b;
  }
  function removeBar() { const b = document.getElementById('fdbm-bar'); if (b) b.remove(); }

  // ========================= 保存/恢复 =========================

  function saveNow(show) {
    const key = draftKey();
    const data = collectData();
    if (!Object.keys(data).length) { if (show) toast('⚠️ 没有可保存的内容', 'warning'); return false; }
    const entry = { url: location.href, title: document.title, data, savedAt: Date.now(), fieldCount: Object.keys(data).length };
    const ok = Store.set(key, entry);
    if (show) toast(ok ? ('✅ 已保存（' + entry.fieldCount + ' 个字段）') : '❌ 保存失败', ok ? 'success' : 'error');
    return ok;
  }

  let watching = false;
  function startWatch() {
    if (watching) return; watching = true;
    let t = null;
    const debounced = () => { clearTimeout(t); t = setTimeout(() => saveNow(false), 600); };
    document.addEventListener('input', e => { const tag = e.target.tagName; if (tag === 'INPUT' || tag === 'TEXTAREA') debounced(); }, true);
    document.addEventListener('change', debounced, true);
    document.addEventListener('click', e => {
      if (e.target.closest && e.target.closest('label, input[type="radio"], input[type="checkbox"]')) setTimeout(debounced, 200);
    }, true);
    window.addEventListener('beforeunload', () => saveNow(false));
    document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'hidden') saveNow(false); });
    toast('👁️ 已开启本页自动保存', 'info');
  }

  function restoreNow() {
    const draft = Store.get(draftKey());
    if (!draft || !draft.data || !Object.keys(draft.data).length) { toast('📭 暂无草稿', 'warning'); return false; }
    if (Date.now() - draft.savedAt > VALID_MS) { toast('⌛ 草稿已过期', 'warning'); return false; }

    const fields = scanFields();
    const map = new Map(fields.map(f => [f.key, f]));
    let restored = 0; const hints = [];

    for (const [k, v] of Object.entries(draft.data)) {
      let f = map.get(k);
      if (!f) {
        // 简单标题匹配兜底
        const kTitle = k.split(':').slice(1).join(':');
        for (const [fk, fv] of map.entries()) {
          if (fk.split(':').slice(1).join(':') === kTitle) { f = fv; break; }
        }
      }
      if (!f) continue;
      try {
        const r = f.set(v);
        if (r === 'hint') hints.push({ title: (fieldTitle(f.item) || f.key), val: v });
        else restored++;
      } catch (e) {}
    }

    const d = new Date(draft.savedAt);
    const timeStr = pad(d.getMonth() + 1) + '-' + pad(d.getDate()) + ' ' + pad(d.getHours()) + ':' + pad(d.getMinutes());
    toast(`📋 已恢复 ${restored} 个字段${hints.length ? '，' + hints.length + ' 项需手动确认' : ''}（${timeStr}）`, restored ? 'success' : 'warning');

    if (hints.length) {
      const html = '<div class="row"><b>⚠️ 以下内容需手动填写：</b></div><div style="margin-top:6px">' +
        hints.map(h => `<div>· <b>${esc(h.title)}</b>：${esc(Array.isArray(h.val) ? (h.val.length + '张图片') : h.val)}</div>`).join('') +
        '</div>';
      bar(html);
      setTimeout(removeBar, 8000);
    }
    startWatch();
    return restored > 0;
  }

  function esc(s) { return String(s || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;'); }

  function smart() {
    Store.cleanup();
    const draft = Store.get(draftKey());
    const valid = draft && draft.data && Object.keys(draft.data).length && (Date.now() - draft.savedAt <= VALID_MS);
    if (valid) {
      const timeStr = new Date(draft.savedAt).toLocaleString('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' });
      const b = bar(`<div class="row"><span>💾 发现草稿：<b>${draft.fieldCount || Object.keys(draft.data).length}</b> 个字段（${timeStr}）</span></div><div class="row" style="margin-top:8px;justify-content:flex-end"><button class="g" id="fdbm-s">另存</button><button class="p" id="fdbm-r">恢复</button></div>`);
      b.querySelector('#fdbm-r').onclick = () => { removeBar(); restoreNow(); };
      b.querySelector('#fdbm-s').onclick = () => { removeBar(); saveNow(true); startWatch(); };
      startWatch();
    } else {
      saveNow(true);
      startWatch();
    }
  }

  window[NS] = {
    __loaded__: true,
    save: () => saveNow(true),
    restore: restoreNow,
    smart,
    clear: () => { Store.remove(draftKey()); toast('🗑️ 已清除', 'info'); }
  };
  return window[NS];
})();
