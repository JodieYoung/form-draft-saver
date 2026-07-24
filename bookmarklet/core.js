/**
 * 表单草稿自动保存 - Bookmarklet 核心脚本（源码，未压缩）
 * 用于手机浏览器（无法安装扩展）场景，通过浏览器书签方式运行
 *
 * 与浏览器插件版本的区别：
 *  - 存储介质：chrome.storage.local → localStorage（存储在被打开网页的同源域名下）
 *  - 触发方式：插件是自动注入 + 自动保存；Bookmarklet 是手动点击书签触发
 *    （因为 iOS/Android 浏览器书签脚本不能像 content_script 一样常驻运行，
 *     只能在用户点击书签的那一刻执行一次性脚本）
 *  - 为弥补"不能自动保存"的缺陷，脚本运行后会挂载事件监听 + 定时器，
 *    只要这个页面还开着（未关闭/未刷新），仍然可以持续自动保存，
 *    刷新或重新打开页面后需要重新点一次书签来恢复草稿 + 重新挂载监听
 *
 * 使用方式：
 *  1. 「保存草稿」书签：点击后立即保存当前表单，并挂载自动保存监听
 *  2. 「恢复草稿」书签：点击后查找本地是否有该页面草稿，如有则自动填回表单
 *  （也可以合并为一个智能书签，见 bookmarklet/build.js 的 SMART 版本）
 */

(function () {
  'use strict';

  const NS = 'FDBM'; // Form Draft BookMarklet 命名空间，防止全局变量污染
  if (window[NS] && window[NS].__loaded__) {
    // 已经加载过，直接复用（避免重复挂载监听器）
    return window[NS];
  }

  const CONFIG = {
    STORAGE_KEY_PREFIX: 'fdbm_draft_',
    MAX_AGE_MS: 7 * 24 * 3600 * 1000, // 7 天
    VALID_MS: 72 * 3600 * 1000,       // 72 小时内有效
    SAVE_DELAY: 600,
    PICKER_SEARCH_WAIT: 900,
    PICKER_CLICK_WAIT: 250,
    SUBFORM_ROW_ADD_DELAY: 700,
  };

  function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }
  function pad(n) { return String(n).padStart(2, '0'); }

  // ========================= Draft Key =========================

  function getDraftKey() {
    const url = new URL(location.href);
    const keep = ['procInstId', 'taskId', 'id', 'formId', 'instId'];
    const p = new URLSearchParams();
    keep.forEach(k => { if (url.searchParams.has(k)) p.set(k, url.searchParams.get(k)); });
    const raw = url.origin + url.pathname + (p.toString() ? '?' + p.toString() : '');
    try { return CONFIG.STORAGE_KEY_PREFIX + btoa(unescape(encodeURIComponent(raw))); }
    catch (e) { return CONFIG.STORAGE_KEY_PREFIX + raw.replace(/[^a-z0-9]/gi, '_').slice(0, 100); }
  }

  // ========================= localStorage 封装 =========================

  const Store = {
    get(key) {
      try { const raw = localStorage.getItem(key); return raw ? JSON.parse(raw) : null; }
      catch (e) { return null; }
    },
    set(key, val) {
      try { localStorage.setItem(key, JSON.stringify(val)); return true; }
      catch (e) { return false; } // 超出配额等
    },
    remove(key) { try { localStorage.removeItem(key); } catch (e) {} },
    cleanup() {
      try {
        const now = Date.now();
        for (let i = localStorage.length - 1; i >= 0; i--) {
          const k = localStorage.key(i);
          if (!k || !k.startsWith(CONFIG.STORAGE_KEY_PREFIX)) continue;
          const v = Store.get(k);
          if (!v || !v.savedAt || (now - v.savedAt > CONFIG.MAX_AGE_MS)) {
            localStorage.removeItem(k);
          }
        }
      } catch (e) {}
    }
  };

  // ========================= 与插件版本一致的字段扫描/恢复逻辑 =========================
  // （以下 Fiber/字段扫描/Picker/图片恢复逻辑与 content.js 完全一致，仅存储层替换）

  function getReactFiber(el) {
    if (!el) return null;
    const key = Object.keys(el).find(k => k.startsWith('__reactFiber') || k.startsWith('__reactInternalInstance'));
    return key ? el[key] : null;
  }

  function findFiberByName(el, names, maxDepth = 30) {
    let fiber = getReactFiber(el);
    let depth = 0;
    while (fiber && depth < maxDepth) {
      const t = fiber.type;
      if (t) {
        const name = typeof t === 'string' ? t : (t.displayName || t.name || '');
        if (names.includes(name)) return fiber;
      }
      fiber = fiber.return;
      depth++;
    }
    return null;
  }

  function getFieldIdFromFiber(el, componentNames, maxDepth = 20) {
    try {
      const fiber = findFiberByName(el, componentNames, maxDepth);
      if (fiber && fiber.memoizedProps && fiber.memoizedProps.fieldId) return fiber.memoizedProps.fieldId;
    } catch (e) {}
    return null;
  }

  // 兼容 jsdom / 极少数不支持 innerText 的环境，回退用 textContent
  function getText(el) {
    if (!el) return '';
    const t = (typeof el.innerText === 'string') ? el.innerText : el.textContent;
    return (t || '').trim();
  }

  function injectImageViaFiber(uploadContainer, files) {
    if (!files || files.length === 0) return false;
    try {
      const candidates = [
        uploadContainer, uploadContainer.querySelector('button'),
        uploadContainer.querySelector('input[type="file"]'), uploadContainer.querySelector('img'),
        uploadContainer.querySelector('[class*="upload"]'),
        ...Array.from(uploadContainer.querySelectorAll('*')).slice(0, 15),
      ].filter(Boolean);
      for (const el of candidates) {
        let fiber = getReactFiber(el); let depth = 0;
        while (fiber && depth < 60) {
          const p = fiber.memoizedProps;
          if (p && p.fieldId && typeof p.onChange === 'function') {
            try { p.onChange(files); return true; } catch (e) {}
          }
          fiber = fiber.return; depth++;
        }
      }
      for (const el of candidates) {
        let fiber = getReactFiber(el); let depth = 0;
        while (fiber && depth < 60) {
          const p = fiber.memoizedProps;
          if (p && typeof p.onChange === 'function' && Array.isArray(p.value)) {
            try { p.onChange(files); return true; } catch (e) {}
          }
          fiber = fiber.return; depth++;
        }
      }
    } catch (e) {}
    return false;
  }

  function getFieldTitle(containerEl) {
    const titleEl = containerEl.querySelector('.jm-form-label-title');
    if (titleEl) {
      const span = titleEl.querySelector('span:not(.required)') || titleEl;
      const text = getText(span);
      if (text) return text;
    }
    for (const sel of ['.form-label', 'label', '[class*="label-title"]', '[class*="form-label"]']) {
      const el = containerEl.querySelector(sel);
      if (el) { const text = getText(el); if (text) return text; }
    }
    return null;
  }

  function setNativeValue(el, value) {
    try {
      const proto = el.tagName === 'TEXTAREA' ? window.HTMLTextAreaElement.prototype : window.HTMLInputElement.prototype;
      const desc = Object.getOwnPropertyDescriptor(proto, 'value');
      if (desc && desc.set) { desc.set.call(el, value); return; }
    } catch (e) {}
    el.value = value;
  }

  function triggerReactiveChange(el) {
    ['input', 'change'].forEach(type => el.dispatchEvent(new Event(type, { bubbles: true, cancelable: true })));
  }

  function isVisible(el) {
    if (!el) return false;
    const rect = el.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0;
  }

  const PICKER_TRIGGER_SELECTORS = [
    '.mtd-prime-select-filter', '.mtd-prime-select-selection', '.mtd-prime-select-selection__rendered',
    '.jm-select-selection', '.jm-picker-selection', '[class*="select-trigger"]',
    '[class*="select-selector"]', '[class*="picker-trigger"]', 'input[readonly]',
  ];
  const PICKER_SEARCH_INPUT_SELECTORS = [
    'input.mtd-prime-input-inner-input', 'input.mtd-prime-select-filter-input',
    'input[class*="select-input"]', 'input[class*="search-input"]', 'input[class*="picker-input"]',
  ];
  const DROPDOWN_SEARCH_SELECTORS = [
    '.mtd-prime-select-dropdown:not([style*="display: none"]) input',
    '.mtd-prime-picker-dropdown:not([style*="display: none"]) input',
    '.jm-select-dropdown:not([style*="display: none"]) input',
    '[class*="select-dropdown"]:not([style*="display: none"]) input',
  ];
  const DROPDOWN_OPTION_SELECTORS = [
    '.mtd-prime-select-dropdown .mtd-prime-select-option:not(.mtd-prime-select-option-disabled)',
    '.mtd-prime-picker-dropdown .mtd-prime-select-option:not(.mtd-prime-select-option-disabled)',
    '.mtd-prime-select-dropdown .mtd-prime-option-item:not([class*="disabled"])',
    '.jm-select-dropdown .jm-option:not(.jm-option-disabled)',
    '[class*="select-dropdown"]:not([style*="display:none"]) [class*="option"]:not([class*="disabled"])',
    '[class*="picker-dropdown"]:not([style*="display:none"]) [class*="option"]:not([class*="disabled"])',
  ];

  function findOpenDropdownInput() {
    for (const sel of DROPDOWN_SEARCH_SELECTORS) {
      try { const input = document.querySelector(sel); if (input && isVisible(input)) return input; } catch (e) {}
    }
    return null;
  }

  async function clickDropdownOption(labelText) {
    const text = labelText.trim();
    for (const selector of DROPDOWN_OPTION_SELECTORS) {
      let options; try { options = document.querySelectorAll(selector); } catch (e) { continue; }
      if (options.length === 0) continue;
      for (const opt of options) if (getText(opt) === text) {
        opt.click(); await sleep(CONFIG.PICKER_CLICK_WAIT); return true;
      }
      for (const opt of options) {
        const t = getText(opt);
        if (t.includes(text) || text.includes(t)) { opt.click(); await sleep(CONFIG.PICKER_CLICK_WAIT); return true; }
      }
    }
    return false;
  }

  function isAlreadySelected(container, labelText) {
    const els = container.querySelectorAll(
      '.mtd-prime-select-filter-label, .mtd-prime-select-value-item, .mtd-prime-select-selection-item, [class*="select-value"]'
    );
    for (const el of els) {
      const clone = el.cloneNode(true);
      clone.querySelectorAll('[class*="close"], [class*="delete"], [class*="remove"], i').forEach(e => e.remove());
      if (getText(clone) === labelText) return true;
    }
    return false;
  }

  async function openPickerAndSearch(container, searchText) {
    let triggered = false;
    for (const sel of PICKER_TRIGGER_SELECTORS) {
      const trigger = container.querySelector(sel);
      if (trigger && isVisible(trigger)) { trigger.click(); triggered = true; break; }
    }
    if (!triggered) container.click();
    await sleep(350);
    let searchInput = null;
    for (const sel of PICKER_SEARCH_INPUT_SELECTORS) {
      const el = container.querySelector(sel);
      if (el && isVisible(el)) { searchInput = el; break; }
    }
    if (!searchInput) searchInput = findOpenDropdownInput();
    if (!searchInput) { await sleep(300); searchInput = findOpenDropdownInput(); }
    if (searchInput) {
      searchInput.focus();
      setNativeValue(searchInput, ''); triggerReactiveChange(searchInput);
      await sleep(100);
      setNativeValue(searchInput, searchText); triggerReactiveChange(searchInput);
    }
    return searchInput;
  }

  function closeDropdown() {
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    document.body.click();
  }

  async function autoRestoreSinglePicker(container, labelText) {
    if (!labelText) return false;
    if (isAlreadySelected(container, labelText)) return true;
    try {
      await openPickerAndSearch(container, labelText);
      await sleep(CONFIG.PICKER_SEARCH_WAIT);
      let success = await clickDropdownOption(labelText);
      if (success) return true;
      await sleep(CONFIG.PICKER_SEARCH_WAIT);
      success = await clickDropdownOption(labelText);
      if (success) return true;
      closeDropdown();
      return false;
    } catch (e) { closeDropdown(); return false; }
  }

  async function autoRestoreMultiPicker(container, tags) {
    if (!tags || tags.length === 0) return { success: 0, failed: [] };
    const successTags = []; const failedTags = [];
    for (const tag of tags) {
      const tagEls = container.querySelectorAll('.mtd-prime-select-multiple-item:not(.mtd-prime-select-multiple-input), .mtd-prime-select-value-item');
      const already = Array.from(tagEls).some(el => {
        const clone = el.cloneNode(true);
        clone.querySelectorAll('[class*="close"], [class*="delete"], i').forEach(e => e.remove());
        return getText(clone) === tag;
      });
      if (already) { successTags.push(tag); continue; }
      try {
        const searchInput = await openPickerAndSearch(container, tag);
        await sleep(CONFIG.PICKER_SEARCH_WAIT);
        let clicked = await clickDropdownOption(tag);
        if (!clicked) { await sleep(CONFIG.PICKER_SEARCH_WAIT); clicked = await clickDropdownOption(tag); }
        if (clicked) {
          successTags.push(tag);
          const inp = searchInput || container.querySelector('input');
          if (inp) { setNativeValue(inp, ''); triggerReactiveChange(inp); }
          await sleep(300);
        } else { failedTags.push(tag); closeDropdown(); await sleep(200); }
      } catch (e) { failedTags.push(tag); closeDropdown(); await sleep(200); }
    }
    return { success: successTags.length, failed: failedTags };
  }

  function getImageFilesFromContainer(container) {
    const candidates = [
      container, container.querySelector('button'), container.querySelector('input[type="file"]'),
      container.querySelector('[class*="upload"]'), ...Array.from(container.querySelectorAll('*')).slice(0, 20),
    ].filter(Boolean);
    for (const el of candidates) {
      let fiber = getReactFiber(el); let depth = 0;
      while (fiber && depth < 60) {
        const p = fiber.memoizedProps;
        if (p && Array.isArray(p.value) && p.value.length > 0) {
          const first = p.value[0];
          if (first && (first.url || first.fileUrl || first.src)) {
            return { files: p.value.map(f => ({
              uid: f.uid || '', url: f.url || f.fileUrl || f.src || '',
              name: f.name || f.fileName || '', type: f.type || f.fileType || '',
              status: f.status || 'done', _raw: f,
            })).filter(f => f.url) };
          }
        }
        fiber = fiber.return; depth++;
      }
    }
    const imgs = container.querySelectorAll('img[src]:not([src=""])');
    if (imgs.length > 0) {
      return { files: Array.from(imgs).map(img => ({ uid: '', url: img.src, name: img.alt || '', type: 'image', status: 'done', _raw: null })) };
    }
    return null;
  }

  async function autoRestoreImage(uploadContainer, savedFiles) {
    if (!savedFiles || savedFiles.length === 0) return false;
    const fileObjects = savedFiles.map((f, i) => f._raw || ({
      uid: f.uid || ('draft_' + Date.now() + '_' + i), url: f.url, fileUrl: f.url, src: f.url,
      name: f.name || f.url.split('/').pop() || '图片', fileName: f.name || '',
      type: f.type || 'image/jpeg', status: 'done', response: { url: f.url }, thumbUrl: f.url,
    }));
    const ok = injectImageViaFiber(uploadContainer, fileObjects);
    if (ok) { await sleep(400); return true; }
    return false;
  }

  function findSubFormInfo() {
    const results = [];
    document.querySelectorAll('.jm-sub-form, .jm-table, [class*="sub-form"], [class*="subForm"]').forEach(sf => {
      if (sf.closest('.jm-sub-form-row, .jm-table-row, .jm-sub-form-item')) return;
      const addButton = sf.querySelector('button[class*="add"], button[class*="Add"], .jm-sub-form-add, .jm-table-add, [class*="add-row"], [class*="addRow"]');
      const rows = sf.querySelectorAll('.jm-sub-form-row, .jm-table-row, .jm-sub-form-item');
      results.push({ container: sf, addButton: addButton || null, rows: Array.from(rows), rowCount: rows.length });
    });
    return results;
  }

  async function clickAddRow(addButton, container) {
    if (!addButton) return null;
    const before = container.querySelectorAll('.jm-sub-form-row, .jm-table-row, .jm-sub-form-item').length;
    addButton.click();
    await sleep(CONFIG.SUBFORM_ROW_ADD_DELAY);
    const all = container.querySelectorAll('.jm-sub-form-row, .jm-table-row, .jm-sub-form-item');
    return all.length > before ? all[all.length - 1] : null;
  }

  // ========================= 字段扫描（保存 + 恢复共用） =========================

  function scanFields() {
    const fields = []; const covered = new Set();

    document.querySelectorAll('.jm-form-item').forEach((item, idx) => {
      const title = getFieldTitle(item);
      const baseKey = title ? ('title:' + title) : ('jm-idx:' + idx);
      if (item.closest('.jm-sub-form-row, .jm-table-row, .jm-sub-form-item')) return;

      // Radio
      const radioGroup = item.querySelector('.mtd-prime-radio-group, .jmselect-radio-group');
      if (radioGroup) {
        const radioInputs = Array.from(radioGroup.querySelectorAll('input.mtd-prime-radio-input, input[type="radio"]'));
        if (radioInputs.length > 0) {
          radioInputs.forEach(r => covered.add(r));
          const fieldId = getFieldIdFromFiber(radioInputs[0], ['RadioGroup'], 15);
          fields.push({
            key: fieldId ? ('fid:radio:' + fieldId) : ('radio:' + baseKey), type: 'radio-group', formItem: item,
            getValue() {
              const checkedInput = radioGroup.querySelector('input:checked');
              if (!checkedInput) return null;
              const lbl = checkedInput.closest('label.mtd-prime-radio, .mtd-prime-radio');
              if (!lbl) return null;
              const lt = lbl.querySelector('.mtd-prime-radio-label') || lbl;
              return { labelText: getText(lt) };
            },
            setValue(savedVal) {
              if (!savedVal) return false;
              const labelText = typeof savedVal === 'object' ? (savedVal.labelText || savedVal.label || null) : String(savedVal);
              if (!labelText) return false;
              let found = false;
              item.querySelectorAll('label.mtd-prime-radio, .mtd-prime-radio-group-item').forEach(lbl => {
                const lt = lbl.querySelector('.mtd-prime-radio-label');
                if (getText(lt || lbl) === labelText) {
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
      const datePicker = item.querySelector('.mtd-prime-date-picker');
      if (datePicker) {
        const dateInput = datePicker.querySelector('input.mtd-prime-input-inner-input');
        if (dateInput) {
          covered.add(dateInput);
          const fieldId = getFieldIdFromFiber(dateInput, ['JMDate', 'DatePicker'], 20);
          fields.push({
            key: fieldId ? ('fid:date:' + fieldId) : ('date:' + baseKey), type: 'datepicker', formItem: item,
            getValue: () => dateInput.value ? { display: dateInput.value } : null,
            setValue(savedVal) {
              const display = typeof savedVal === 'object' ? savedVal.display : String(savedVal);
              if (!display || dateInput.value === display) return;
              dateInput.focus(); setNativeValue(dateInput, display); triggerReactiveChange(dateInput);
              setTimeout(() => {
                dateInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
                dateInput.blur();
              }, 100);
            }
          });
          return;
        }
      }

      // 多选 Picker
      const multiSelect = item.querySelector('.mtd-prime-select.mtd-prime-select-multiple, .mtd-prime-picker-multiple');
      if (multiSelect) {
        const fieldId = getFieldIdFromFiber(multiSelect.querySelector('input') || multiSelect, ['Picker', 'JMPeople', 'JMSelect'], 20);
        const getTags = () => {
          const tagEls = multiSelect.querySelectorAll('.mtd-prime-select-multiple-item:not(.mtd-prime-select-multiple-input), .mtd-prime-select-value-item');
          const tags = [];
          tagEls.forEach(t => {
            const clone = t.cloneNode(true);
            clone.querySelectorAll('[class*="close"], [class*="delete"], i').forEach(e => e.remove());
            const text = getText(clone); if (text) tags.push(text);
          });
          return tags;
        };
        fields.push({
          key: fieldId ? ('fid:multi:' + fieldId) : ('multi:' + baseKey), type: 'multi-select', formItem: item,
          getValue() { const tags = getTags(); return tags.length > 0 ? { tags } : null; },
          setValue(savedVal) {
            const tags = savedVal && savedVal.tags ? savedVal.tags : null;
            if (!tags || tags.length === 0) return false;
            return autoRestoreMultiPicker(multiSelect, tags).then(({ success, failed }) => {
              if (failed.length > 0) return { partialHint: true, failedTags: failed, successCount: success };
              return success > 0;
            });
          }
        });
        multiSelect.querySelectorAll('input').forEach(i => covered.add(i));
        return;
      }

      // 单选 Picker
      const singleSelect = item.querySelector('.mtd-prime-select:not(.mtd-prime-select-multiple)');
      if (singleSelect) {
        const fieldId = getFieldIdFromFiber(singleSelect.querySelector('input') || singleSelect, ['Picker', 'JMAssociatedRecord', 'JMSelect'], 20);
        const getLabel = () => {
          const labelEl = singleSelect.querySelector('.mtd-prime-select-filter-label, .mtd-prime-select-value-item, .mtd-prime-select-selection-item');
          if (labelEl) {
            const clone = labelEl.cloneNode(true);
            clone.querySelectorAll('[class*="close"], [class*="delete"]').forEach(e => e.remove());
            return getText(clone) || null;
          }
          return null;
        };
        fields.push({
          key: fieldId ? ('fid:single:' + fieldId) : ('single:' + baseKey), type: 'single-select', formItem: item,
          getValue() { const label = getLabel(); return label ? { label } : null; },
          setValue(savedVal) {
            const label = savedVal && savedVal.label ? savedVal.label : (typeof savedVal === 'string' ? savedVal : null);
            if (!label) return false;
            return autoRestoreSinglePicker(singleSelect, label).then(success => success ? true : 'hint');
          }
        });
        singleSelect.querySelectorAll('input').forEach(i => covered.add(i));
        return;
      }

      // 图片
      const uploadContainer = item.querySelector('.JMUpload, .form-ui-upload, [class*="jm-upload"]');
      if (uploadContainer) {
        const fieldId = getFieldIdFromFiber(uploadContainer.querySelector('button') || uploadContainer, ['JMImage', 'JMUpload'], 20);
        fields.push({
          key: fieldId ? ('fid:image:' + fieldId) : ('image:' + baseKey), type: 'image-upload', formItem: item,
          getValue() { return getImageFilesFromContainer(uploadContainer); },
          setValue(savedVal) {
            if (!savedVal || !savedVal.files || savedVal.files.length === 0) return false;
            return autoRestoreImage(uploadContainer, savedVal.files).then(success => success ? true : 'hint');
          }
        });
        return;
      }

      // 文本
      const textInputs = item.querySelectorAll('input.mtd-prime-input-inner-input:not([type="file"]):not([type="hidden"]):not([type="radio"]):not([type="checkbox"]), textarea');
      textInputs.forEach((input, iIdx) => {
        if (covered.has(input)) return; covered.add(input);
        const fieldId = getFieldIdFromFiber(input, ['JMInput', 'JMTextarea', 'Input', 'Textarea'], 15);
        const inputKey = fieldId ? ('fid:text:' + fieldId) : (baseKey + (textInputs.length > 1 ? ':input' + iIdx : ''));
        fields.push({
          key: 'text:' + inputKey, type: 'text', formItem: item,
          getValue: () => input.value || null,
          setValue(val) { if (!val || input.value === val) return; setNativeValue(input, val); triggerReactiveChange(input); }
        });
      });
    });

    // 子表单
    const subFormInfos = findSubFormInfo();
    subFormInfos.forEach((sfInfo, sfIdx) => {
      const sfFieldId = getFieldIdFromFiber(sfInfo.container, ['JMSubForm', 'JMTable'], 20);
      const sfKeyPrefix = sfFieldId ? ('fid:subform:' + sfFieldId) : ('subform:idx:' + sfIdx);
      fields.push({ key: sfKeyPrefix + ':_rowCount', type: 'subform-rowcount', formItem: sfInfo.container, addButton: sfInfo.addButton,
        getValue: () => sfInfo.rowCount, setValue: () => true });
      sfInfo.rows.forEach((row, rowIdx) => scanSubFormRow(row, rowIdx, sfKeyPrefix, covered, fields));
    });

    // 兜底
    document.querySelectorAll('input:not([type="radio"]):not([type="checkbox"]):not([type="file"]):not([type="hidden"]):not([type="submit"]):not([type="button"]), textarea')
      .forEach((el, i) => {
        if (covered.has(el) || el.disabled || el.readOnly) return;
        const ph = el.placeholder || el.name || el.id;
        fields.push({
          key: 'fallback:' + (ph || 'input_' + i), type: 'fallback-text',
          getValue: () => el.value || null,
          setValue(val) { if (!val || el.value === val) return; setNativeValue(el, val); triggerReactiveChange(el); }
        });
      });

    // checkbox
    document.querySelectorAll('input[type="checkbox"]').forEach((el, idx) => {
      if (el.disabled || covered.has(el)) return;
      const parentItem = el.closest('.jm-form-item, .form-item');
      const title = parentItem ? getFieldTitle(parentItem) : null;
      fields.push({
        key: 'checkbox:' + (title ? title + ':' + idx : 'idx:' + idx), type: 'checkbox',
        getValue: () => (el.checked ? true : null),
        setValue(val) { if (el.checked !== !!val) { el.click(); triggerReactiveChange(el); } }
      });
    });

    return fields;
  }

  function scanSubFormRow(row, rowIdx, sfKeyPrefix, covered, fields) {
    const rowPrefix = sfKeyPrefix + ':row' + rowIdx + ':';
    row.querySelectorAll('.mtd-prime-radio-group').forEach((rg, rgIdx) => {
      const radioInputs = Array.from(rg.querySelectorAll('input[type="radio"]'));
      if (radioInputs.length === 0) return;
      radioInputs.forEach(r => covered.add(r));
      const fieldId = getFieldIdFromFiber(radioInputs[0], ['RadioGroup'], 15);
      fields.push({
        key: fieldId ? ('fid:sub-radio:' + fieldId + ':row' + rowIdx) : (rowPrefix + 'radio:' + rgIdx), type: 'sub-radio', formItem: row,
        getValue() {
          const checked = rg.querySelector('input:checked');
          if (!checked) return null;
          const lbl = checked.closest('label.mtd-prime-radio');
          const lt = lbl && lbl.querySelector('.mtd-prime-radio-label');
          return lt ? getText(lt) : null;
        },
        setValue(labelText) {
          if (!labelText) return false;
          let found = false;
          rg.querySelectorAll('label.mtd-prime-radio').forEach(lbl => {
            const lt = lbl.querySelector('.mtd-prime-radio-label');
            if (lt && getText(lt) === labelText) {
              const ri = lbl.querySelector('input[type="radio"]');
              if (ri && !ri.checked) lbl.click();
              found = true;
            }
          });
          return found;
        }
      });
    });
    row.querySelectorAll('input.mtd-prime-input-inner-input:not([type="radio"]):not([type="checkbox"]):not([type="file"]), textarea').forEach((input, iIdx) => {
      if (covered.has(input)) return; covered.add(input);
      const fieldId = getFieldIdFromFiber(input, ['JMInput', 'JMTextarea', 'Input', 'Textarea'], 15);
      fields.push({
        key: fieldId ? ('fid:sub-text:' + fieldId + ':row' + rowIdx) : (rowPrefix + 'input:' + iIdx), type: 'sub-text', formItem: row,
        getValue: () => input.value || null,
        setValue(val) { if (!val || input.value === val) return; setNativeValue(input, val); triggerReactiveChange(input); }
      });
    });
  }

  // ========================= 收集数据 =========================

  function collectFormData() {
    const data = {};
    scanFields().forEach(f => {
      try { const v = f.getValue(); if (v !== null && v !== undefined && v !== '') data[f.key] = v; }
      catch (e) {}
    });
    return data;
  }

  // ========================= UI: Toast =========================

  function ensureStyle() {
    if (document.getElementById('fdbm-style')) return;
    const style = document.createElement('style');
    style.id = 'fdbm-style';
    style.textContent = `
      #fdbm-toast{position:fixed;top:20px;left:50%;transform:translateX(-50%) translateY(-20px);
        padding:11px 20px;border-radius:10px;font:500 13px/1.4 -apple-system,BlinkMacSystemFont,"PingFang SC",sans-serif;
        color:#fff;box-shadow:0 6px 24px rgba(0,0,0,.25);z-index:2147483647;opacity:0;
        transition:opacity .3s,transform .3s;max-width:88vw;text-align:center;pointer-events:none;}
      #fdbm-toast.show{opacity:1;transform:translateX(-50%) translateY(0);}
      #fdbm-toast.success{background:linear-gradient(135deg,#16a34a,#15803d);}
      #fdbm-toast.info{background:linear-gradient(135deg,#2563eb,#1d4ed8);}
      #fdbm-toast.warning{background:linear-gradient(135deg,#d97706,#b45309);}
      #fdbm-toast.error{background:linear-gradient(135deg,#dc2626,#b91c1c);}
      #fdbm-bar{position:fixed;left:12px;right:12px;bottom:12px;z-index:2147483646;
        background:rgba(255,255,255,.98);border:1px solid #e5e7eb;border-radius:14px;
        box-shadow:0 8px 28px rgba(0,0,0,.18);font:13px/1.4 -apple-system,BlinkMacSystemFont,"PingFang SC",sans-serif;
        padding:12px 14px;display:flex;align-items:center;gap:10px;
        animation:fdbmUp .25s ease;}
      @keyframes fdbmUp{from{opacity:0;transform:translateY(16px);}to{opacity:1;transform:translateY(0);}}
      #fdbm-bar .fdbm-icon{font-size:18px;flex-shrink:0;}
      #fdbm-bar .fdbm-text{flex:1;min-width:0;color:#374151;}
      #fdbm-bar .fdbm-text b{color:#111827;}
      #fdbm-bar button{border:none;border-radius:8px;padding:8px 14px;font-size:13px;font-weight:600;
        cursor:pointer;flex-shrink:0;}
      #fdbm-bar .fdbm-btn-primary{background:#2563eb;color:#fff;}
      #fdbm-bar .fdbm-btn-ghost{background:#f3f4f6;color:#6b7280;}
    `;
    document.head.appendChild(style);
  }

  function showToast(message, type) {
    ensureStyle();
    const old = document.getElementById('fdbm-toast');
    if (old) old.remove();
    const toast = document.createElement('div');
    toast.id = 'fdbm-toast';
    toast.className = type || 'info';
    toast.textContent = message;
    document.body.appendChild(toast);
    requestAnimationFrame(() => toast.classList.add('show'));
    setTimeout(() => {
      toast.classList.remove('show');
      setTimeout(() => toast.remove(), 350);
    }, 3200);
  }

  function showBar(html) {
    ensureStyle();
    const old = document.getElementById('fdbm-bar');
    if (old) old.remove();
    const bar = document.createElement('div');
    bar.id = 'fdbm-bar';
    bar.innerHTML = html;
    document.body.appendChild(bar);
    return bar;
  }

  function removeBar() {
    const bar = document.getElementById('fdbm-bar');
    if (bar) bar.remove();
  }

  // ========================= 保存 =========================

  let saveTimer = null;
  let autoWatchStarted = false;

  function saveDraftNow(showToastMsg = true) {
    const key = getDraftKey();
    const data = collectFormData();
    if (Object.keys(data).length === 0) {
      if (showToastMsg) showToast('⚠️ 当前页面没有可保存的内容', 'warning');
      return false;
    }
    const entry = { url: location.href, title: document.title, data, savedAt: Date.now(), fieldCount: Object.keys(data).length };
    const ok = Store.set(key, entry);
    if (showToastMsg) {
      showToast(ok ? ('✅ 草稿已保存（' + entry.fieldCount + ' 个字段）') : '❌ 保存失败（存储空间不足）', ok ? 'success' : 'error');
    }
    return ok;
  }

  function startAutoWatch() {
    if (autoWatchStarted) return;
    autoWatchStarted = true;

    const debounceSave = () => {
      clearTimeout(saveTimer);
      saveTimer = setTimeout(() => saveDraftNow(false), CONFIG.SAVE_DELAY);
    };

    document.addEventListener('input', (e) => {
      const tag = e.target && e.target.tagName && e.target.tagName.toLowerCase();
      if (['input', 'textarea', 'select'].includes(tag)) debounceSave();
    }, true);
    document.addEventListener('change', (e) => {
      const tag = e.target && e.target.tagName && e.target.tagName.toLowerCase();
      if (['input', 'textarea', 'select'].includes(tag)) debounceSave();
    }, true);
    document.addEventListener('click', (e) => {
      const el = e.target;
      if (!el) return;
      if (el.tagName === 'INPUT' && (el.type === 'radio' || el.type === 'checkbox')) { setTimeout(debounceSave, 100); return; }
      if (el.closest && el.closest('label.mtd-prime-radio, .mtd-prime-radio-group-item')) { setTimeout(debounceSave, 200); return; }
      if (el.closest && el.closest('[class*="option"]:not([class*="disabled"])')) { setTimeout(debounceSave, 500); return; }
      if (el.closest && el.closest('.JMUpload, .form-ui-upload, [class*="jm-upload"]')) { setTimeout(debounceSave, 2000); return; }
    }, true);
    window.addEventListener('beforeunload', () => saveDraftNow(false));
    document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'hidden') saveDraftNow(false); });

    showToast('👁️ 已开启本页自动保存监听（关闭页面前也会自动存一次）', 'info');
  }

  // ========================= 恢复 =========================

  function isAsyncField(type) {
    return ['single-select', 'multi-select', 'image-upload'].includes(type);
  }

  async function restoreOneRound(draftData, fieldMap) {
    let restored = 0; const hints = []; const unmatched = [];
    const asyncEntries = []; const syncEntries = [];
    for (const [savedKey, savedVal] of Object.entries(draftData)) {
      if (savedKey.includes(':_rowCount')) continue;
      let field = fieldMap.get(savedKey);
      if (!field) for (const [fk, fv] of fieldMap.entries()) { if (isKeyMatch(savedKey, fk)) { field = fv; break; } }
      if (!field) { unmatched.push(savedKey); continue; }
      (isAsyncField(field.type) ? asyncEntries : syncEntries).push({ savedKey, savedVal, field });
    }
    for (const { savedKey, savedVal, field } of syncEntries) {
      try {
        const result = field.setValue(savedVal);
        if (result === 'hint') hints.push({ field, savedVal });
        else if (result !== false && result !== undefined) restored++;
      } catch (e) { unmatched.push(savedKey); }
    }
    for (const { savedVal, field } of asyncEntries) {
      try {
        const r = field.setValue(savedVal);
        const result = (r && typeof r.then === 'function') ? await r : r;
        if (result === 'hint') hints.push({ field, savedVal });
        else if (result === true) restored++;
        else if (result && result.partialHint) { restored += result.successCount || 0; hints.push({ field, savedVal: { tags: result.failedTags } }); }
        else if (result !== false) restored++;
      } catch (e) { hints.push({ field, savedVal }); }
    }
    return { restored, hints, unmatched };
  }

  async function restoreSubFormRows(draftData) {
    const subFormInfos = findSubFormInfo();
    for (const sfInfo of subFormInfos) {
      const sfFieldId = getFieldIdFromFiber(sfInfo.container, ['JMSubForm', 'JMTable'], 20);
      const sfKeyPrefix = sfFieldId ? ('fid:subform:' + sfFieldId) : ('subform:idx:' + subFormInfos.indexOf(sfInfo));
      const savedRowCount = draftData[sfKeyPrefix + ':_rowCount'];
      let needed = -1;
      if (savedRowCount !== undefined) needed = savedRowCount;
      else {
        let maxRow = -1;
        for (const sk of Object.keys(draftData)) {
          if (sk.startsWith(sfKeyPrefix + ':row')) {
            const m = sk.match(/:row(\d+):/);
            if (m) { const n = parseInt(m[1], 10); if (n > maxRow) maxRow = n; }
          }
        }
        if (maxRow >= 0) needed = maxRow + 1;
      }
      if (needed > sfInfo.rowCount && sfInfo.addButton) {
        for (let i = sfInfo.rowCount; i < needed; i++) await clickAddRow(sfInfo.addButton, sfInfo.container);
      }
    }
  }

  function isKeyMatch(savedKey, curKey) {
    const s = extractTitle(savedKey), c = extractTitle(curKey);
    if (!s || !c) return false;
    const s30 = s.slice(0, 30), c30 = c.slice(0, 30);
    return s30 === c30 || c.includes(s30) || s.includes(c30);
  }
  function extractTitle(key) {
    const prefixes = ['fid:radio:', 'fid:date:', 'fid:multi:', 'fid:single:', 'fid:image:',
      'fid:sub-radio:', 'fid:sub-text:', 'fid:text:', 'radio:title:', 'text:title:', 'date:title:',
      'multi:title:', 'single:title:', 'image:title:', 'title:'];
    for (const p of prefixes) if (key.startsWith(p)) return key.slice(p.length);
    return null;
  }

  async function restoreDraftFlow(showProgress = true) {
    const key = getDraftKey();
    const draft = Store.get(key);
    if (!draft || !draft.data || Object.keys(draft.data).length === 0) {
      showToast('📭 当前页面暂无草稿', 'warning');
      return false;
    }
    if (Date.now() - draft.savedAt > CONFIG.VALID_MS) {
      showToast('⌛ 草稿已过期（超过 72 小时）', 'warning');
      return false;
    }

    if (showProgress) showToast('⏳ 正在恢复草稿…', 'info');

    // 第一轮：radio
    let fields = scanFields(); let fieldMap = new Map(fields.map(f => [f.key, f]));
    const radioKeys = new Set();
    for (const [sk, sv] of Object.entries(draft.data)) {
      if (sk.includes(':_rowCount')) continue;
      const f = fieldMap.get(sk);
      if (f && f.type === 'radio-group') { radioKeys.add(sk); try { f.setValue(sv); } catch (e) {} }
    }
    await sleep(1000);

    await restoreSubFormRows(draft.data);
    await sleep(CONFIG.SUBFORM_ROW_ADD_DELAY);

    fields = scanFields(); fieldMap = new Map(fields.map(f => [f.key, f]));
    const remaining = {};
    for (const [sk, sv] of Object.entries(draft.data)) if (!radioKeys.has(sk) && !sk.includes(':_rowCount')) remaining[sk] = sv;

    const round2 = await restoreOneRound(remaining, fieldMap);
    let total = radioKeys.size + round2.restored;
    const hints = [...round2.hints];

    if (round2.unmatched.length > 0) {
      await sleep(1200);
      fields = scanFields(); fieldMap = new Map(fields.map(f => [f.key, f]));
      const round3Data = {};
      round2.unmatched.forEach(sk => { if (draft.data[sk] !== undefined) round3Data[sk] = draft.data[sk]; });
      const round3 = await restoreOneRound(round3Data, fieldMap);
      total += round3.restored; hints.push(...round3.hints);
    }

    const d = new Date(draft.savedAt);
    const timeStr = pad(d.getMonth() + 1) + '-' + pad(d.getDate()) + ' ' + pad(d.getHours()) + ':' + pad(d.getMinutes());
    const hintMsg = hints.length > 0 ? ('，' + hints.length + ' 项需手动确认') : '';
    showToast(`📋 已恢复 ${total} 个字段${hintMsg}（保存于 ${timeStr}）`, total > 0 ? 'success' : 'warning');

    if (hints.length > 0) showHintList(hints, draft.savedAt);
    startAutoWatch();
    return total > 0;
  }

  function showHintList(hints, savedAt) {
    const d = new Date(savedAt);
    const timeStr = pad(d.getMonth() + 1) + '-' + pad(d.getDate()) + ' ' + pad(d.getHours()) + ':' + pad(d.getMinutes());
    let html = `<div class="fdbm-icon">⚠️</div><div class="fdbm-text">以下 ${hints.length} 项未能自动恢复（草稿 ${timeStr}），请手动核对：<br/>`;
    html += hints.map(({ field, savedVal }) => {
      const title = (field.formItem ? (getFieldTitle(field.formItem) || field.key) : field.key).slice(0, 20);
      let val = '';
      if (savedVal && savedVal.tags) val = savedVal.tags.join('、');
      else if (savedVal && savedVal.label) val = savedVal.label;
      else if (savedVal && savedVal.files) val = savedVal.files.map(f => f.name || '图片').join('、');
      return `<b>${escHtml(title)}</b>：${escHtml(val)}`;
    }).join('<br/>');
    html += `</div>`;
    const bar = showBar(html);
    // 8秒后自动关闭，或点击背景关闭
    setTimeout(removeBar, 8000);
  }

  function escHtml(str) {
    return String(str || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  }

  // ========================= 智能入口 =========================

  async function smartRun() {
    Store.cleanup();
    const key = getDraftKey();
    const draft = Store.get(key);
    const hasValidDraft = draft && draft.data && Object.keys(draft.data).length > 0 && (Date.now() - draft.savedAt <= CONFIG.VALID_MS);

    if (hasValidDraft) {
      const timeStr = new Date(draft.savedAt).toLocaleString('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' });
      const bar = showBar(`
        <div class="fdbm-icon">💾</div>
        <div class="fdbm-text">发现草稿：<b>${draft.fieldCount || Object.keys(draft.data).length}</b> 个字段（${timeStr}）</div>
        <button class="fdbm-btn-ghost" id="fdbm-btn-save">另存当前</button>
        <button class="fdbm-btn-primary" id="fdbm-btn-restore">恢复草稿</button>
      `);
      bar.querySelector('#fdbm-btn-restore').onclick = async () => { removeBar(); await restoreDraftFlow(); };
      bar.querySelector('#fdbm-btn-save').onclick = () => { removeBar(); saveDraftNow(true); startAutoWatch(); };
      startAutoWatch();
    } else {
      saveDraftNow(true);
      startAutoWatch();
    }
  }

  const api = {
    __loaded__: true,
    save: () => saveDraftNow(true),
    restore: () => restoreDraftFlow(true),
    smart: smartRun,
    clear: () => { Store.remove(getDraftKey()); showToast('🗑️ 当前页面草稿已清除', 'info'); },
  };
  window[NS] = api;
  return api;
})();
