/**
 * 表单草稿自动保存 - 移动端 Bookmarklet 版本
 * 适用场景：iOS Safari / Android 任意浏览器（无需安装任何插件或 App）
 *
 * 与桌面 Chrome 插件版（content.js）核心扫描/恢复逻辑保持一致，
 * 仅将存储层从 chrome.storage.local 替换为 localStorage，
 * 并去掉了 background.js / popup 弹窗依赖，改为页面内悬浮工具条 UI。
 *
 * 使用方式：
 *  1. 在手机浏览器书签中新建一个书签，网址填：
 *     javascript:(function(){var s=document.createElement('script');
 *     s.src='https://你的域名/mobile/form-draft-mobile.js?t='+Date.now();
 *     document.body.appendChild(s);})();
 *  2. 打开要保存草稿的表单页面，点击该书签即可唤出悬浮工具条
 *     （保存草稿 / 恢复草稿 / 清除草稿）
 *
 * 支持保存/恢复的组件类型（与桌面版一致）：
 *  - Radio 单选、文本输入框/Textarea、日期选择器
 *  - 多选/单选 Picker（下拉搜索自动选择）
 *  - 图片上传（Fiber onChange 注入 + 只读预览兜底）
 *  - Checkbox、子表单/动态新增行
 */
(function () {
  'use strict';

  // 防止重复注入：如果工具条已存在，直接切换显示/隐藏后退出
  var existingBar = document.getElementById('fdm-bar');
  if (existingBar) {
    existingBar.classList.toggle('fdm-collapsed');
    return;
  }

  // ========================= 配置 =========================
  var CONFIG = {
    STORAGE_KEY_PREFIX: 'form_draft_mobile_',
    RESTORE_MAX_RETRIES: 20,
    RESTORE_RETRY_INTERVAL: 2000,
    SUBFORM_ROW_ADD_DELAY: 700,
    PICKER_SEARCH_WAIT: 900,
    PICKER_CLICK_WAIT: 250,
    MAX_DRAFT_AGE_MS: 72 * 3600 * 1000, // 72小时
  };

  var isRestoring = false;
  var toastEl = null;

  // ========================= 工具函数 =========================

  function pad(n) { return String(n).padStart(2, '0'); }
  function sleep(ms) { return new Promise(function (r) { setTimeout(r, ms); }); }

  function getReactFiber(el) {
    if (!el) return null;
    var key = Object.keys(el).find(function (k) {
      return k.indexOf('__reactFiber') === 0 || k.indexOf('__reactInternalInstance') === 0;
    });
    return key ? el[key] : null;
  }

  function findFiberByName(el, names, maxDepth) {
    maxDepth = maxDepth || 30;
    var fiber = getReactFiber(el);
    var depth = 0;
    while (fiber && depth < maxDepth) {
      var t = fiber.type;
      if (t) {
        var name = typeof t === 'string' ? t : (t.displayName || t.name || '');
        if (names.indexOf(name) !== -1) return fiber;
      }
      fiber = fiber.return;
      depth++;
    }
    return null;
  }

  function findFieldFiber(el, maxDepth) {
    maxDepth = maxDepth || 30;
    var fiber = getReactFiber(el);
    var depth = 0;
    while (fiber && depth < maxDepth) {
      var p = fiber.memoizedProps;
      if (p && p.fieldId && p.value !== undefined) return fiber;
      fiber = fiber.return;
      depth++;
    }
    return null;
  }

  function getFieldIdFromFiber(el, componentNames, maxDepth) {
    maxDepth = maxDepth || 20;
    try {
      var fiber = findFiberByName(el, componentNames, maxDepth);
      if (fiber && fiber.memoizedProps && fiber.memoizedProps.fieldId) {
        return fiber.memoizedProps.fieldId;
      }
    } catch (e) { /* ignore */ }
    return null;
  }

  function injectImageViaFiber(uploadContainer, files) {
    if (!files || files.length === 0) return false;
    try {
      var candidates = [
        uploadContainer,
        uploadContainer.querySelector('button'),
        uploadContainer.querySelector('input[type="file"]'),
        uploadContainer.querySelector('img'),
        uploadContainer.querySelector('[class*="upload"]'),
        uploadContainer.querySelector('[class*="Upload"]'),
      ].concat(Array.prototype.slice.call(uploadContainer.querySelectorAll('*'), 0, 15))
        .filter(Boolean);

      var i, el, fiber, depth, p;

      // 第一优先级：找有 fieldId 的 onChange
      for (i = 0; i < candidates.length; i++) {
        el = candidates[i];
        fiber = getReactFiber(el);
        depth = 0;
        while (fiber && depth < 60) {
          p = fiber.memoizedProps;
          if (p && p.fieldId && typeof p.onChange === 'function') {
            try { p.onChange(files); return true; } catch (e) { /* try next */ }
          }
          fiber = fiber.return;
          depth++;
        }
      }

      // 第二优先级：value 是数组的 onChange
      for (i = 0; i < candidates.length; i++) {
        el = candidates[i];
        fiber = getReactFiber(el);
        depth = 0;
        while (fiber && depth < 60) {
          p = fiber.memoizedProps;
          if (p && typeof p.onChange === 'function' && Array.isArray(p.value)) {
            try { p.onChange(files); return true; } catch (e) { /* try next */ }
          }
          if (p && typeof p.onUploadChange === 'function') {
            try { p.onUploadChange({ fileList: files }); return true; } catch (e) { /* try next */ }
          }
          fiber = fiber.return;
          depth++;
        }
      }

      // 第三优先级：任何 onChange
      for (i = 0; i < candidates.length; i++) {
        el = candidates[i];
        fiber = getReactFiber(el);
        depth = 0;
        while (fiber && depth < 60) {
          p = fiber.memoizedProps;
          if (p && typeof p.onChange === 'function' &&
              (p.value === undefined || p.value === null || Array.isArray(p.value))) {
            try { p.onChange(files); return true; } catch (e) { /* try next */ }
          }
          fiber = fiber.return;
          depth++;
        }
      }
    } catch (e) {
      console.warn('[FormDraftMobile] 图片 Fiber 注入失败:', e);
    }
    return false;
  }

  // ========================= Draft Key =========================

  function getDraftKey() {
    var url = new URL(window.location.href);
    var keep = ['procInstId', 'taskId', 'id', 'formId', 'instId'];
    var p = new URLSearchParams();
    keep.forEach(function (k) {
      if (url.searchParams.has(k)) p.set(k, url.searchParams.get(k));
    });
    var raw = url.origin + url.pathname + (p.toString() ? '?' + p.toString() : '');
    try {
      return CONFIG.STORAGE_KEY_PREFIX + btoa(unescape(encodeURIComponent(raw)));
    } catch (e) {
      return CONFIG.STORAGE_KEY_PREFIX + raw.replace(/[^a-z0-9]/gi, '_').slice(0, 100);
    }
  }

  // ========================= localStorage 存储封装 =========================
  // 用 localStorage 代替 chrome.storage.local，接口保持同步（Promise 包一层方便复用桌面版调用习惯）

  function storageSet(obj) {
    try {
      Object.keys(obj).forEach(function (k) {
        localStorage.setItem(k, JSON.stringify(obj[k]));
      });
      return Promise.resolve();
    } catch (e) {
      console.error('[FormDraftMobile] 保存失败（可能是隐私模式或空间不足）:', e);
      return Promise.reject(e);
    }
  }

  function storageGet(key) {
    try {
      var raw = localStorage.getItem(key);
      var result = {};
      if (raw) result[key] = JSON.parse(raw);
      return Promise.resolve(result);
    } catch (e) {
      return Promise.resolve({});
    }
  }

  function storageRemove(key) {
    try { localStorage.removeItem(key); } catch (e) { /* ignore */ }
    return Promise.resolve();
  }

  function storageGetAllDraftKeys() {
    var keys = [];
    for (var i = 0; i < localStorage.length; i++) {
      var k = localStorage.key(i);
      if (k && k.indexOf(CONFIG.STORAGE_KEY_PREFIX) === 0) keys.push(k);
    }
    return keys;
  }

  // ========================= 字段标题获取 =========================

  function getFieldTitle(containerEl) {
    var titleEl = containerEl.querySelector('.jm-form-label-title');
    if (titleEl) {
      var span = titleEl.querySelector('span:not(.required)') || titleEl;
      var text = span.innerText.trim();
      if (text) return text;
    }
    var selectors = ['.form-label', 'label', '[class*="label-title"]', '[class*="form-label"]'];
    for (var i = 0; i < selectors.length; i++) {
      var el = containerEl.querySelector(selectors[i]);
      if (el) {
        var t = el.innerText.trim();
        if (t) return t;
      }
    }
    return null;
  }

  // ========================= 原生值工具 =========================

  function setNativeValue(el, value) {
    try {
      var proto = el.tagName === 'TEXTAREA'
        ? window.HTMLTextAreaElement.prototype
        : window.HTMLInputElement.prototype;
      var desc = Object.getOwnPropertyDescriptor(proto, 'value');
      if (desc && desc.set) { desc.set.call(el, value); return; }
    } catch (e) { /* fallback */ }
    el.value = value;
  }

  function triggerReactiveChange(el) {
    ['input', 'change'].forEach(function (type) {
      el.dispatchEvent(new Event(type, { bubbles: true, cancelable: true }));
    });
  }

  // ========================= Picker 自动恢复 =========================

  var PICKER_TRIGGER_SELECTORS = [
    '.mtd-prime-select-filter',
    '.mtd-prime-select-selection',
    '.mtd-prime-select-selection__rendered',
    '.jm-select-selection',
    '.jm-picker-selection',
    '[class*="select-trigger"]',
    '[class*="select-selector"]',
    '[class*="picker-trigger"]',
    'input[readonly]',
  ];

  var PICKER_SEARCH_INPUT_SELECTORS = [
    'input.mtd-prime-input-inner-input',
    'input.mtd-prime-select-filter-input',
    'input[class*="select-input"]',
    'input[class*="search-input"]',
    'input[class*="picker-input"]',
  ];

  var DROPDOWN_SEARCH_SELECTORS = [
    '.mtd-prime-select-dropdown:not([style*="display: none"]) input',
    '.mtd-prime-picker-dropdown:not([style*="display: none"]) input',
    '.jm-select-dropdown:not([style*="display: none"]) input',
    '[class*="select-dropdown"]:not([style*="display: none"]) input',
    '[class*="picker-dropdown"]:not([style*="display: none"]) input',
  ];

  var DROPDOWN_OPTION_SELECTORS = [
    '.mtd-prime-select-dropdown .mtd-prime-select-option:not(.mtd-prime-select-option-disabled)',
    '.mtd-prime-picker-dropdown .mtd-prime-select-option:not(.mtd-prime-select-option-disabled)',
    '.mtd-prime-select-dropdown .mtd-prime-option-item:not([class*="disabled"])',
    '.mtd-prime-picker-dropdown .mtd-prime-option-item:not([class*="disabled"])',
    '.mtd-prime-select-dropdown [class*="option-item"]:not([class*="disabled"])',
    '.jm-select-dropdown .jm-option:not(.jm-option-disabled)',
    '[class*="select-dropdown"]:not([style*="display:none"]) [class*="option"]:not([class*="disabled"])',
    '[class*="picker-dropdown"]:not([style*="display:none"]) [class*="option"]:not([class*="disabled"])',
    '[class*="dropdown-list"] [class*="item"]:not([class*="disabled"])',
    '[class*="jm-picker"] [class*="option"]:not([class*="disabled"])',
    '[class*="picker-panel"] [class*="item"]:not([class*="disabled"])',
    '.mtd-prime-modal [class*="option"]:not([class*="disabled"])',
    '.mtd-prime-dialog [class*="option"]:not([class*="disabled"])',
  ];

  function findOpenDropdownInput() {
    for (var i = 0; i < DROPDOWN_SEARCH_SELECTORS.length; i++) {
      try {
        var input = document.querySelector(DROPDOWN_SEARCH_SELECTORS[i]);
        if (input && isVisible(input)) return input;
      } catch (e) { /* ignore */ }
    }
    return null;
  }

  function isVisible(el) {
    if (!el) return false;
    var rect = el.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0;
  }

  function clickDropdownOption(labelText) {
    var text = labelText.trim();

    function tryClick() {
      for (var s = 0; s < DROPDOWN_OPTION_SELECTORS.length; s++) {
        var options;
        try { options = document.querySelectorAll(DROPDOWN_OPTION_SELECTORS[s]); } catch (e) { continue; }
        if (options.length === 0) continue;

        for (var i = 0; i < options.length; i++) {
          var optText = options[i].innerText.trim();
          if (optText === text) return options[i];
        }
        for (var j = 0; j < options.length; j++) {
          var optText2 = options[j].innerText.trim();
          if (optText2.indexOf(text) !== -1 || text.indexOf(optText2) !== -1) return options[j];
        }
      }
      var allVisible = document.querySelectorAll(
        '[class*="option"]:not([class*="disabled"]):not([class*="group"]), [class*="list-item"]:not([class*="disabled"])'
      );
      for (var k = 0; k < allVisible.length; k++) {
        var el = allVisible[k];
        if (!isVisible(el)) continue;
        var t = el.innerText.trim();
        if (t === text || t.indexOf(text) !== -1) return el;
      }
      return null;
    }

    var target = tryClick();
    if (!target) return Promise.resolve(false);
    target.click();
    return sleep(CONFIG.PICKER_CLICK_WAIT).then(function () { return true; });
  }

  function isAlreadySelected(container, labelText) {
    var selectedEls = container.querySelectorAll(
      '.mtd-prime-select-filter-label, .mtd-prime-select-value-item, ' +
      '.mtd-prime-select-selection-item, [class*="select-value"], ' +
      '[class*="selected-item"]:not([class*="close"]):not([class*="delete"]), ' +
      '.jm-select-selected'
    );
    for (var i = 0; i < selectedEls.length; i++) {
      var clone = selectedEls[i].cloneNode(true);
      clone.querySelectorAll('[class*="close"], [class*="delete"], [class*="remove"], i').forEach(function (e) { e.remove(); });
      if (clone.innerText.trim() === labelText) return true;
    }
    return false;
  }

  function openPickerAndSearch(container, searchText) {
    var triggered = false;
    for (var i = 0; i < PICKER_TRIGGER_SELECTORS.length; i++) {
      var trigger = container.querySelector(PICKER_TRIGGER_SELECTORS[i]);
      if (trigger && isVisible(trigger)) { trigger.click(); triggered = true; break; }
    }
    if (!triggered) container.click();

    return sleep(350).then(function () {
      var searchInput = null;
      for (var j = 0; j < PICKER_SEARCH_INPUT_SELECTORS.length; j++) {
        var el = container.querySelector(PICKER_SEARCH_INPUT_SELECTORS[j]);
        if (el && isVisible(el)) { searchInput = el; break; }
      }
      if (!searchInput) searchInput = findOpenDropdownInput();
      if (searchInput) return searchInput;
      return sleep(300).then(function () { return findOpenDropdownInput(); });
    }).then(function (searchInput) {
      if (searchInput) {
        searchInput.focus();
        setNativeValue(searchInput, '');
        triggerReactiveChange(searchInput);
        return sleep(100).then(function () {
          setNativeValue(searchInput, searchText);
          triggerReactiveChange(searchInput);
          return searchInput;
        });
      }
      return null;
    });
  }

  function closeDropdown() {
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    document.body.click();
  }

  function autoRestoreSinglePicker(container, labelText) {
    if (!labelText) return Promise.resolve(false);
    if (isAlreadySelected(container, labelText)) return Promise.resolve(true);

    return openPickerAndSearch(container, labelText)
      .then(function () { return sleep(CONFIG.PICKER_SEARCH_WAIT); })
      .then(function () { return clickDropdownOption(labelText); })
      .then(function (success) {
        if (success) return true;
        return sleep(CONFIG.PICKER_SEARCH_WAIT).then(function () { return clickDropdownOption(labelText); });
      })
      .then(function (success) {
        if (success) return true;
        var inlineOpts = container.querySelectorAll(
          '[class*="option"]:not([class*="disabled"]), [class*="item"]:not([class*="disabled"])'
        );
        for (var i = 0; i < inlineOpts.length; i++) {
          var opt = inlineOpts[i];
          if (!isVisible(opt)) continue;
          if (opt.innerText.trim() === labelText) {
            opt.click();
            return sleep(CONFIG.PICKER_CLICK_WAIT).then(function () { return true; });
          }
        }
        closeDropdown();
        return false;
      })
      .catch(function (e) {
        console.warn('[FormDraftMobile] 单选 Picker 恢复失败:', e);
        closeDropdown();
        return false;
      });
  }

  function autoRestoreMultiPicker(container, tags) {
    if (!tags || tags.length === 0) return Promise.resolve({ success: 0, failed: [] });

    var successTags = [];
    var failedTags = [];

    function isAlreadyTagSelected(tag) {
      var tagEls = container.querySelectorAll(
        '.mtd-prime-select-multiple-item:not(.mtd-prime-select-multiple-input), ' +
        '.mtd-prime-select-value-item, [class*="select-tag"]:not([class*="input"]), ' +
        '[class*="selected-tag"], [class*="tag-item"]'
      );
      for (var i = 0; i < tagEls.length; i++) {
        var clone = tagEls[i].cloneNode(true);
        clone.querySelectorAll('[class*="close"], [class*="delete"], [class*="remove"], i').forEach(function (e) { e.remove(); });
        if (clone.innerText.trim() === tag) return true;
      }
      return false;
    }

    function processTag(idx) {
      if (idx >= tags.length) return Promise.resolve();
      var tag = tags[idx];

      if (isAlreadyTagSelected(tag)) {
        successTags.push(tag);
        return processTag(idx + 1);
      }

      var searchInputRef = null;
      return openPickerAndSearch(container, tag)
        .then(function (searchInput) {
          searchInputRef = searchInput;
          return sleep(CONFIG.PICKER_SEARCH_WAIT);
        })
        .then(function () { return clickDropdownOption(tag); })
        .then(function (clicked) {
          if (clicked) return true;
          return sleep(CONFIG.PICKER_SEARCH_WAIT).then(function () { return clickDropdownOption(tag); });
        })
        .then(function (clicked) {
          if (clicked) {
            successTags.push(tag);
            var inp = searchInputRef || container.querySelector('input');
            if (inp) {
              setNativeValue(inp, '');
              triggerReactiveChange(inp);
            }
            return sleep(300);
          } else {
            failedTags.push(tag);
            closeDropdown();
            return sleep(200);
          }
        })
        .catch(function () {
          failedTags.push(tag);
          closeDropdown();
          return sleep(200);
        })
        .then(function () { return processTag(idx + 1); });
    }

    return processTag(0).then(function () {
      return { success: successTags.length, failed: failedTags };
    });
  }

  // ========================= 图片自动恢复 =========================

  function getImageFilesFromContainer(container) {
    var candidates = [
      container,
      container.querySelector('button'),
      container.querySelector('input[type="file"]'),
      container.querySelector('[class*="upload"]'),
      container.querySelector('[class*="Upload"]'),
    ].concat(Array.prototype.slice.call(container.querySelectorAll('*'), 0, 20))
      .filter(Boolean);

    for (var i = 0; i < candidates.length; i++) {
      var fiber = getReactFiber(candidates[i]);
      var depth = 0;
      while (fiber && depth < 60) {
        var p = fiber.memoizedProps;
        if (p && Array.isArray(p.value) && p.value.length > 0) {
          var first = p.value[0];
          if (first && (first.url || first.fileUrl || first.src)) {
            var files = p.value.map(function (f) {
              return {
                uid: f.uid || '',
                url: f.url || f.fileUrl || f.src || '',
                name: f.name || f.fileName || '',
                type: f.type || f.fileType || '',
                status: f.status || 'done',
                _raw: f,
              };
            }).filter(function (f) { return f.url; });
            return { files: files };
          }
        }
        fiber = fiber.return;
        depth++;
      }
    }

    var imgs = container.querySelectorAll('img[src]:not([src=""])');
    if (imgs.length > 0) {
      return {
        files: Array.prototype.map.call(imgs, function (img) {
          return { uid: '', url: img.src, name: img.alt || '', type: 'image', status: 'done', _raw: null };
        }),
      };
    }
    return null;
  }

  function uploadContainerHasImage(container, url) {
    if (!url) return false;
    var imgs = container.querySelectorAll('img[src]');
    for (var i = 0; i < imgs.length; i++) {
      if (imgs[i].src === url || imgs[i].getAttribute('src') === url) return true;
    }
    return false;
  }

  // 一些第三方 React 组件（尤其是子表单/表格行内的图片列，Fiber 结构更深更复杂，容易匹配到错误的
  // onChange）在拿到不认识的 onChange 数据结构时，会在内部渲染阶段抛出异常，被组件自身的错误边界
  // （ErrorBoundary）捕获，并在原位置展示类似"Image组件渲染出错了"的纯文本提示。这种崩溃状态一旦发生，
  // 用 innerHTML 做 DOM 快照回滚并不能真正恢复 React 组件内部状态（真实 DOM 和 Fiber 树会不一致），
  // 所以必须能识别出这种情况，并记住该字段，后续同一字段直接跳过注入、只用只读预览兜底。
  //
  // 关键点：ErrorBoundary 触发时，React 往往会把出错的整个子树（可能比 uploadContainer 更大的范围，
  // 例如整个表格单元格/表单项）替换成新的错误提示节点，导致我们手里持有的旧 uploadContainer 引用
  // 直接从文档树上被摘除（detached）。如果只检测这个旧引用自身的 innerText，会因为它已经不是当前
  // 显示的节点而永远读到"无错误"的假阴性结果。因此这里同时做两件事：
  //  1) 判断旧引用是否还在文档树中（isConnected），一旦掉线直接视为异常；
  //  2) 用容器仍然有效时向上找一层稳定的行/表单项范围（不会被 ErrorBoundary 整体替换掉），
  //     在这个更大范围内查找错误文案，覆盖"错误节点只是替换了 uploadContainer 的某个祖先"的情况。
  function containerShowsRenderError(container, scopeContainer) {
    var pattern = /渲染(出错|失败|异常)|组件.*(出错|异常|崩溃)|Something went wrong|Component Error|渲染错误/i;

    if (!container || !container.isConnected) return true;

    var text = (container.innerText || '').trim();
    if (text && pattern.test(text)) return true;

    if (scopeContainer && scopeContainer.isConnected) {
      var scopeText = (scopeContainer.innerText || '').trim();
      if (scopeText && pattern.test(scopeText)) return true;
    }

    return false;
  }

  var unsafeImageFieldSignatures = {};

  function getImageFieldSignature(uploadContainer) {
    var fieldId = getFieldIdFromFiber(
      uploadContainer.querySelector('button') || uploadContainer,
      ['JMImage', 'JMUpload'], 20
    );
    if (fieldId) return 'fid:' + fieldId;
    var formItem = uploadContainer.closest('.jm-form-item, .jm-sub-form-row, .jm-table-row');
    var title = formItem ? getFieldTitle(formItem) : null;
    return title ? 'title:' + title : null;
  }

  // ErrorBoundary 崩溃时，React 常常会把出错的整个子树（可能大到覆盖 uploadContainer 本身）
  // 替换成新节点，导致旧的 uploadContainer 引用从文档树上被摘除。因此这里额外向上找一层
  // "稳定祖先"：表单项/表格行级别的容器本身几乎不会被图片组件自身的 ErrorBoundary 整体替换掉，
  // 用它来兜底定位降级预览的插入位置和错误检测范围。
  function getStableScopeContainer(uploadContainer) {
    return uploadContainer.closest('.jm-form-item, .jm-sub-form-row, .jm-table-row') || uploadContainer.parentElement;
  }

  function renderFallbackImagePreview(uploadContainer, savedFiles, scopeContainer) {
    if (!savedFiles || savedFiles.length === 0) return;

    var anchor = (uploadContainer && uploadContainer.isConnected) ? uploadContainer : null;
    var mountParent = anchor ? anchor.parentElement : (scopeContainer && scopeContainer.isConnected ? scopeContainer : null);
    if (!mountParent) return;

    var old = mountParent.querySelector(':scope > .fdm-img-fallback');
    if (old) old.remove();

    var wrap = document.createElement('div');
    wrap.className = 'fdm-img-fallback';

    var header = document.createElement('div');
    header.className = 'fdm-if-header';
    header.textContent = '📷 草稿中保留的 ' + savedFiles.length + ' 张图片（需手动重新上传）';
    wrap.appendChild(header);

    var list = document.createElement('div');
    list.className = 'fdm-if-list';
    savedFiles.forEach(function (f) {
      if (!f.url) return;
      var a = document.createElement('a');
      a.href = f.url;
      a.target = '_blank';
      a.rel = 'noopener noreferrer';
      a.className = 'fdm-if-thumb-link';
      a.title = f.name || '查看原图';

      var img = document.createElement('img');
      img.src = f.url;
      img.alt = f.name || '';
      img.className = 'fdm-if-thumb';
      img.loading = 'lazy';
      img.addEventListener('error', function () { a.style.display = 'none'; });

      a.appendChild(img);
      list.appendChild(a);
    });
    wrap.appendChild(list);

    if (anchor) {
      anchor.insertAdjacentElement('afterend', wrap);
    } else {
      mountParent.insertBefore(wrap, mountParent.firstChild);
    }
  }

  function autoRestoreImage(uploadContainer, savedFiles) {
    if (!savedFiles || savedFiles.length === 0) return Promise.resolve(false);

    var signature = getImageFieldSignature(uploadContainer);
    var scopeContainer = getStableScopeContainer(uploadContainer);

    // 该字段此前已确认注入会导致组件崩溃，本次直接跳过注入，只用只读预览兜底
    if (signature && unsafeImageFieldSignatures[signature]) {
      renderFallbackImagePreview(uploadContainer, savedFiles, scopeContainer);
      return Promise.resolve('fallback');
    }

    var fileObjects = savedFiles.map(function (f, i) {
      if (f._raw) return f._raw;
      return {
        uid: f.uid || ('draft_' + Date.now() + '_' + i),
        url: f.url, fileUrl: f.url, src: f.url,
        name: f.name || f.url.split('/').pop() || '图片',
        fileName: f.name || '',
        type: f.type || 'image/jpeg',
        status: 'done',
        response: { url: f.url },
        thumbUrl: f.url,
      };
    });

    var ok = injectImageViaFiber(uploadContainer, fileObjects);
    if (ok) {
      // React 从执行 onChange 到状态更新、抛异常、ErrorBoundary 捕获并重新渲染错误 UI，
      // 这一整套流程耗时不固定（移动设备性能较弱时可能更慢），单次固定延时判断容易在错误 UI
      // 还没渲染出来之前就完成了检测，造成漏判。这里改为多次轮询探测，只要在窗口期内
      // 任意一次检测到崩溃迹象就立即降级，避免死等到最长等待时间。
      var checkAttempts = [200, 400, 700, 1100];
      var checkIndex = 0;

      var pollCheck = function () {
        if (containerShowsRenderError(uploadContainer, scopeContainer)) {
          if (signature) unsafeImageFieldSignatures[signature] = true;
          renderFallbackImagePreview(uploadContainer, savedFiles, scopeContainer);
          var errTitle = getFieldTitle(scopeContainer || uploadContainer) || '图片';
          showToastMsg('⚠️「' + errTitle + '」自动恢复导致组件异常，已改为只读预览，建议刷新页面后手动重新上传', 'warning');
          return 'fallback';
        }
        checkIndex++;
        if (checkIndex < checkAttempts.length) {
          return sleep(checkAttempts[checkIndex] - checkAttempts[checkIndex - 1]).then(pollCheck);
        }
        var allShown = savedFiles.every(function (f) { return uploadContainerHasImage(uploadContainer, f.url); });
        if (allShown) return true;
        renderFallbackImagePreview(uploadContainer, savedFiles, scopeContainer);
        return 'fallback';
      };

      return sleep(checkAttempts[0]).then(pollCheck);
    }

    renderFallbackImagePreview(uploadContainer, savedFiles, scopeContainer);
    return Promise.resolve('fallback');
  }

  // ========================= 子表单/表格识别 =========================

  function findSubFormInfo() {
    var results = [];
    document.querySelectorAll('.jm-sub-form, .jm-table, [class*="sub-form"], [class*="subForm"]').forEach(function (sf) {
      if (sf.closest('.jm-sub-form-row, .jm-table-row, .jm-sub-form-item')) return;
      var addButton = sf.querySelector(
        'button[class*="add"], button[class*="Add"], .jm-sub-form-add, .jm-table-add, ' +
        '[class*="add-row"], [class*="addRow"]'
      );
      var rows = sf.querySelectorAll('.jm-sub-form-row, .jm-table-row, .jm-sub-form-item');
      results.push({ container: sf, addButton: addButton || null, rows: Array.prototype.slice.call(rows), rowCount: rows.length });
    });
    return results;
  }

  function clickAddRow(addButton, container) {
    if (!addButton) return Promise.resolve(null);
    var beforeCount = container.querySelectorAll('.jm-sub-form-row, .jm-table-row, .jm-sub-form-item').length;
    addButton.click();
    return sleep(CONFIG.SUBFORM_ROW_ADD_DELAY).then(function () {
      var allRows = container.querySelectorAll('.jm-sub-form-row, .jm-table-row, .jm-sub-form-item');
      if (allRows.length > beforeCount) return allRows[allRows.length - 1];
      return null;
    });
  }

  // ========================= 字段扫描（核心，与桌面版逻辑一致） =========================

  function scanFields() {
    var fields = [];
    var coveredInputs = new Set();

    document.querySelectorAll('.jm-form-item').forEach(function (item, idx) {
      var title = getFieldTitle(item);
      var baseKey = title ? ('title:' + title) : ('jm-idx:' + idx);

      if (item.closest('.jm-sub-form-row, .jm-table-row, .jm-sub-form-item')) return;

      // 1. Radio 组
      var radioGroup = item.querySelector('.mtd-prime-radio-group, .jmselect-radio-group');
      if (radioGroup) {
        var radioInputs = Array.prototype.slice.call(
          radioGroup.querySelectorAll('input.mtd-prime-radio-input, input[type="radio"]')
        );
        if (radioInputs.length > 0) {
          radioInputs.forEach(function (r) { coveredInputs.add(r); });
          var fieldId = getFieldIdFromFiber(radioInputs[0], ['RadioGroup'], 15);

          fields.push({
            key: fieldId ? ('fid:radio:' + fieldId) : ('radio:' + baseKey),
            type: 'radio-group',
            formItem: item,

            getValue: function () {
              try {
                var fiber = findFiberByName(radioInputs[0], ['RadioGroup'], 15);
                if (fiber && fiber.memoizedProps) {
                  var p = fiber.memoizedProps;
                  var v = p.value;
                  if (v !== null && v !== undefined && v !== '') {
                    var checkedInput = radioGroup.querySelector('input:checked');
                    if (checkedInput) {
                      var lbl = checkedInput.closest('label.mtd-prime-radio');
                      var lt = lbl && lbl.querySelector('.mtd-prime-radio-label');
                      if (lt) return { fiberValue: String(v), labelText: lt.innerText.trim() };
                    }
                    return { fiberValue: String(v), labelText: String(v) };
                  }
                }
              } catch (e) { /* fallback */ }
              var checkedInput2 = radioGroup.querySelector('input:checked');
              if (!checkedInput2) return null;
              var lbl2 = checkedInput2.closest('label.mtd-prime-radio, .mtd-prime-radio');
              if (!lbl2) return null;
              var lt2 = lbl2.querySelector('.mtd-prime-radio-label') || lbl2;
              return { labelText: lt2.innerText.trim() };
            },

            setValue: function (savedVal) {
              if (!savedVal) return false;
              var labelText = typeof savedVal === 'object' ? (savedVal.labelText || savedVal.label || null) : String(savedVal);
              if (!labelText) return false;
              var labels = item.querySelectorAll('label.mtd-prime-radio, .mtd-prime-radio-group-item');
              var found = false;
              labels.forEach(function (lbl) {
                var lt = lbl.querySelector('.mtd-prime-radio-label');
                var text = (lt ? lt.innerText : lbl.innerText).trim();
                if (text === labelText) {
                  var radioInput = lbl.querySelector('input[type="radio"]');
                  if (radioInput && !radioInput.checked) {
                    lbl.click();
                    setTimeout(function () {
                      if (!radioInput.checked) {
                        radioInput.checked = true;
                        ['input', 'change'].forEach(function (t) {
                          radioInput.dispatchEvent(new Event(t, { bubbles: true }));
                        });
                      }
                    }, 50);
                  }
                  found = true;
                }
              });
              return found;
            }
          });
          return;
        }
      }

      // 2. 日期选择器
      var datePicker = item.querySelector('.mtd-prime-date-picker');
      if (datePicker) {
        var dateInput = datePicker.querySelector('input.mtd-prime-input-inner-input');
        if (dateInput) {
          coveredInputs.add(dateInput);
          var dFieldId = getFieldIdFromFiber(dateInput, ['JMDate', 'DatePicker'], 20);

          fields.push({
            key: dFieldId ? ('fid:date:' + dFieldId) : ('date:' + baseKey),
            type: 'datepicker',
            formItem: item,

            getValue: function () {
              var displayVal = dateInput.value;
              var timestampVal = null;
              try {
                var fiber = findFieldFiber(dateInput);
                if (fiber && fiber.memoizedProps.value) timestampVal = fiber.memoizedProps.value;
              } catch (e) { /* ignore */ }
              if (!displayVal) return null;
              return { display: displayVal, timestamp: timestampVal };
            },

            setValue: function (savedVal) {
              var display = typeof savedVal === 'object' ? savedVal.display : String(savedVal);
              if (!display) return;
              if (dateInput.value === display) return;
              dateInput.focus();
              setNativeValue(dateInput, display);
              triggerReactiveChange(dateInput);
              setTimeout(function () {
                dateInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
                dateInput.blur();
              }, 100);
            }
          });
          return;
        }
      }

      // 3. 多选 Picker
      var multiSelect = item.querySelector('.mtd-prime-select.mtd-prime-select-multiple, .mtd-prime-picker-multiple');
      if (multiSelect) {
        var mFieldId = getFieldIdFromFiber(multiSelect.querySelector('input') || multiSelect, ['Picker', 'JMPeople', 'JMSelect'], 20);

        var getSelectedTags = function () {
          var tagEls = multiSelect.querySelectorAll(
            '.mtd-prime-select-multiple-item:not(.mtd-prime-select-multiple-input), ' +
            '.mtd-prime-select-value-item, [class*="select-tag"]:not([class*="input"])'
          );
          var tags = [];
          tagEls.forEach(function (t) {
            var clone = t.cloneNode(true);
            clone.querySelectorAll('[class*="close"], [class*="delete"], i.mtd-prime-icon').forEach(function (e) { e.remove(); });
            var text = clone.innerText.trim();
            if (text) tags.push(text);
          });
          return tags;
        };

        fields.push({
          key: mFieldId ? ('fid:multi:' + mFieldId) : ('multi:' + baseKey),
          type: 'multi-select',
          formItem: item,

          getValue: function () {
            var tags = getSelectedTags();
            try {
              var anyEl = multiSelect.querySelector('input') || multiSelect;
              var fiber = findFiberByName(anyEl, ['Picker', 'JMPeople', 'JMSelect'], 20);
              if (fiber && fiber.memoizedProps && fiber.memoizedProps.value) {
                var v = fiber.memoizedProps.value;
                if (Array.isArray(v) && v.length > 0) {
                  var fiberTags = v.map(function (it) { return it.label || it.name || it.text || String(it); }).filter(Boolean);
                  if (fiberTags.length > 0) return { tags: fiberTags.length >= tags.length ? fiberTags : tags };
                }
              }
            } catch (e) { /* fallback */ }
            return tags.length > 0 ? { tags: tags } : null;
          },

          setValue: function (savedVal) {
            var tags = savedVal && savedVal.tags ? savedVal.tags : null;
            if (!tags || tags.length === 0) return false;
            return autoRestoreMultiPicker(multiSelect, tags).then(function (res) {
              if (res.failed.length > 0) {
                return { partialHint: true, failedTags: res.failed, successCount: res.success };
              }
              return res.success > 0 ? true : false;
            });
          }
        });
        multiSelect.querySelectorAll('input').forEach(function (i) { coveredInputs.add(i); });
        return;
      }

      // 4. 单选 Picker
      var singleSelectInItem = item.querySelector('.mtd-prime-select:not(.mtd-prime-select-multiple)');
      if (singleSelectInItem) {
        var sFieldId = getFieldIdFromFiber(singleSelectInItem.querySelector('input') || singleSelectInItem, ['Picker', 'JMAssociatedRecord', 'JMSelect'], 20);

        var getSelectedLabel = function () {
          var labelEl = singleSelectInItem.querySelector(
            '.mtd-prime-select-filter-label, .mtd-prime-select-value-item, ' +
            '.mtd-prime-select-selection-item, [class*="select-value"]'
          );
          if (labelEl) {
            var clone = labelEl.cloneNode(true);
            clone.querySelectorAll('[class*="close"], [class*="delete"]').forEach(function (e) { e.remove(); });
            return clone.innerText.trim() || null;
          }
          return null;
        };

        fields.push({
          key: sFieldId ? ('fid:single:' + sFieldId) : ('single:' + baseKey),
          type: 'single-select',
          formItem: item,

          getValue: function () {
            var label = getSelectedLabel();
            try {
              var anyEl = singleSelectInItem.querySelector('input') || singleSelectInItem;
              var fiber = findFiberByName(anyEl, ['Picker', 'JMAssociatedRecord', 'JMSelect'], 20);
              if (fiber && fiber.memoizedProps && fiber.memoizedProps.value) {
                var v = fiber.memoizedProps.value;
                if (v && (v.label || v.name || v.text)) return { label: v.label || v.name || v.text };
              }
            } catch (e) { /* fallback */ }
            return label ? { label: label } : null;
          },

          setValue: function (savedVal) {
            var label = savedVal && savedVal.label ? savedVal.label : (typeof savedVal === 'string' ? savedVal : null);
            if (!label) return false;
            return autoRestoreSinglePicker(singleSelectInItem, label).then(function (success) {
              if (!success) return 'hint';
              return true;
            });
          }
        });
        singleSelectInItem.querySelectorAll('input').forEach(function (i) { coveredInputs.add(i); });
        return;
      }

      // 5. 图片上传 — 跳过，不保存/不恢复

      // 6. 普通文本输入框 / Textarea
      var textInputs = item.querySelectorAll(
        'input.mtd-prime-input-inner-input:not([type="file"]):not([type="hidden"]):not([type="radio"]):not([type="checkbox"]), textarea'
      );
      textInputs.forEach(function (input, iIdx) {
        if (coveredInputs.has(input)) return;
        coveredInputs.add(input);
        var tFieldId = getFieldIdFromFiber(input, ['JMInput', 'JMTextarea', 'Input', 'Textarea'], 15);
        var inputKey = tFieldId ? ('fid:text:' + tFieldId) : (baseKey + (textInputs.length > 1 ? ':input' + iIdx : ''));

        fields.push({
          key: 'text:' + inputKey,
          type: 'text',
          formItem: item,
          getValue: function () { return input.value || null; },
          setValue: function (val) {
            if (!val || input.value === val) return;
            setNativeValue(input, val);
            triggerReactiveChange(input);
          }
        });
      });
    });

    // -------- 子表单/动态新增行 --------
    var subFormInfos = findSubFormInfo();
    subFormInfos.forEach(function (sfInfo, sfIdx) {
      var sfFieldId = getFieldIdFromFiber(sfInfo.container, ['JMSubForm', 'JMTable'], 20);
      var sfKeyPrefix = sfFieldId ? ('fid:subform:' + sfFieldId) : ('subform:idx:' + sfIdx);

      fields.push({
        key: sfKeyPrefix + ':_rowCount',
        type: 'subform-rowcount',
        formItem: sfInfo.container,
        getValue: function () { return sfInfo.rowCount; },
        setValue: function () { return true; }
      });

      sfInfo.rows.forEach(function (row, rowIdx) {
        scanSubFormRow(row, rowIdx, sfKeyPrefix, coveredInputs, fields);
      });
    });

    // -------- 兜底：未覆盖的 input/textarea --------
    document.querySelectorAll(
      'input:not([type="radio"]):not([type="checkbox"]):not([type="file"]):not([type="hidden"]):not([type="submit"]):not([type="button"]), textarea'
    ).forEach(function (el, globalIdx) {
      if (coveredInputs.has(el)) return;
      if (el.disabled || el.readOnly) return;
      var ph = el.placeholder || el.name || el.id;
      fields.push({
        key: 'fallback:' + (ph || 'input_' + globalIdx),
        type: 'fallback-text',
        getValue: function () { return el.value || null; },
        setValue: function (val) {
          if (!val || el.value === val) return;
          setNativeValue(el, val);
          triggerReactiveChange(el);
        }
      });
    });

    // -------- 独立 Checkbox --------
    document.querySelectorAll('input[type="checkbox"]').forEach(function (el, idx) {
      if (el.disabled || coveredInputs.has(el)) return;
      var parentItem = el.closest('.jm-form-item, .form-item');
      var title = parentItem ? getFieldTitle(parentItem) : null;
      fields.push({
        key: 'checkbox:' + (title ? title + ':' + idx : 'idx:' + idx),
        type: 'checkbox',
        getValue: function () { return el.checked ? true : null; },
        setValue: function (val) {
          if (el.checked !== !!val) {
            el.click();
            triggerReactiveChange(el);
          }
        }
      });
    });

    return fields;
  }

  function scanSubFormRow(row, rowIdx, sfKeyPrefix, coveredInputs, fields) {
    var rowPrefix = sfKeyPrefix + ':row' + rowIdx + ':';

    row.querySelectorAll('.mtd-prime-radio-group, .jmselect-radio-group').forEach(function (rg, rgIdx) {
      var radioInputs = Array.prototype.slice.call(rg.querySelectorAll('input[type="radio"]'));
      if (radioInputs.length === 0) return;
      radioInputs.forEach(function (r) { coveredInputs.add(r); });
      var fieldId = getFieldIdFromFiber(radioInputs[0], ['RadioGroup'], 15);
      var key = fieldId ? ('fid:sub-radio:' + fieldId + ':row' + rowIdx) : (rowPrefix + 'radio:' + rgIdx);

      fields.push({
        key: key, type: 'sub-radio', formItem: row,
        getValue: function () {
          var checked = rg.querySelector('input:checked');
          if (!checked) return null;
          var lbl = checked.closest('label.mtd-prime-radio');
          var lt = lbl && lbl.querySelector('.mtd-prime-radio-label');
          return lt ? lt.innerText.trim() : null;
        },
        setValue: function (labelText) {
          if (!labelText) return false;
          var found = false;
          rg.querySelectorAll('label.mtd-prime-radio').forEach(function (lbl) {
            var lt = lbl.querySelector('.mtd-prime-radio-label');
            if (lt && lt.innerText.trim() === labelText) {
              var ri = lbl.querySelector('input[type="radio"]');
              if (ri && !ri.checked) lbl.click();
              found = true;
            }
          });
          return found;
        }
      });
    });

    row.querySelectorAll('.mtd-prime-date-picker').forEach(function (dp, dpIdx) {
      var dateInput = dp.querySelector('input.mtd-prime-input-inner-input');
      if (!dateInput) return;
      coveredInputs.add(dateInput);
      var fieldId = getFieldIdFromFiber(dateInput, ['JMDate', 'DatePicker'], 20);
      var key = fieldId ? ('fid:sub-date:' + fieldId + ':row' + rowIdx) : (rowPrefix + 'date:' + dpIdx);

      fields.push({
        key: key, type: 'sub-datepicker', formItem: row,
        getValue: function () {
          var displayVal = dateInput.value;
          var timestampVal = null;
          try {
            var fiber = findFieldFiber(dateInput);
            if (fiber && fiber.memoizedProps.value) timestampVal = fiber.memoizedProps.value;
          } catch (e) { /* ignore */ }
          if (!displayVal) return null;
          return { display: displayVal, timestamp: timestampVal };
        },
        setValue: function (savedVal) {
          var display = typeof savedVal === 'object' ? savedVal.display : String(savedVal);
          if (!display || dateInput.value === display) return;
          dateInput.focus();
          setNativeValue(dateInput, display);
          triggerReactiveChange(dateInput);
          setTimeout(function () {
            dateInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
            dateInput.blur();
          }, 100);
        }
      });
    });

    row.querySelectorAll('.mtd-prime-select.mtd-prime-select-multiple, .mtd-prime-picker-multiple').forEach(function (ms, msIdx) {
      var fieldId = getFieldIdFromFiber(ms.querySelector('input') || ms, ['Picker', 'JMPeople', 'JMSelect'], 20);
      var key = fieldId ? ('fid:sub-multi:' + fieldId + ':row' + rowIdx) : (rowPrefix + 'multi:' + msIdx);

      var getSelectedTags = function () {
        var tagEls = ms.querySelectorAll(
          '.mtd-prime-select-multiple-item:not(.mtd-prime-select-multiple-input), ' +
          '.mtd-prime-select-value-item, [class*="select-tag"]:not([class*="input"])'
        );
        var tags = [];
        tagEls.forEach(function (t) {
          var clone = t.cloneNode(true);
          clone.querySelectorAll('[class*="close"], [class*="delete"], i.mtd-prime-icon').forEach(function (e) { e.remove(); });
          var text = clone.innerText.trim();
          if (text) tags.push(text);
        });
        return tags;
      };

      fields.push({
        key: key, type: 'sub-multi-select', formItem: row,
        getValue: function () {
          var tags = getSelectedTags();
          return tags.length > 0 ? { tags: tags } : null;
        },
        setValue: function (savedVal) {
          var tags = savedVal && savedVal.tags ? savedVal.tags : null;
          if (!tags || tags.length === 0) return false;
          return autoRestoreMultiPicker(ms, tags).then(function (res) {
            if (res.failed.length > 0) return { partialHint: true, failedTags: res.failed, successCount: res.success };
            return res.success > 0 ? true : false;
          });
        }
      });
      ms.querySelectorAll('input').forEach(function (i) { coveredInputs.add(i); });
    });

    row.querySelectorAll('.mtd-prime-select:not(.mtd-prime-select-multiple)').forEach(function (ss, ssIdx) {
      var fieldId = getFieldIdFromFiber(ss.querySelector('input') || ss, ['Picker', 'JMAssociatedRecord', 'JMSelect'], 20);
      var key = fieldId ? ('fid:sub-single:' + fieldId + ':row' + rowIdx) : (rowPrefix + 'single:' + ssIdx);

      var getSelectedLabel = function () {
        var labelEl = ss.querySelector(
          '.mtd-prime-select-filter-label, .mtd-prime-select-value-item, ' +
          '.mtd-prime-select-selection-item, [class*="select-value"]'
        );
        if (labelEl) {
          var clone = labelEl.cloneNode(true);
          clone.querySelectorAll('[class*="close"], [class*="delete"]').forEach(function (e) { e.remove(); });
          return clone.innerText.trim() || null;
        }
        return null;
      };

      fields.push({
        key: key, type: 'sub-single-select', formItem: row,
        getValue: function () {
          var label = getSelectedLabel();
          return label ? { label: label } : null;
        },
        setValue: function (savedVal) {
          var label = savedVal && savedVal.label ? savedVal.label : (typeof savedVal === 'string' ? savedVal : null);
          if (!label) return false;
          return autoRestoreSinglePicker(ss, label).then(function (success) {
            if (!success) return 'hint';
            return true;
          });
        }
      });
      ss.querySelectorAll('input').forEach(function (i) { coveredInputs.add(i); });
    });

    // 图片上传 — 跳过，不保存/不恢复

    row.querySelectorAll(
      'input.mtd-prime-input-inner-input:not([type="radio"]):not([type="checkbox"]):not([type="file"]), textarea'
    ).forEach(function (input, iIdx) {
      if (coveredInputs.has(input)) return;
      coveredInputs.add(input);
      var fieldId = getFieldIdFromFiber(input, ['JMInput', 'JMTextarea', 'Input', 'Textarea'], 15);
      var key = fieldId ? ('fid:sub-text:' + fieldId + ':row' + rowIdx) : (rowPrefix + 'input:' + iIdx);

      fields.push({
        key: key, type: 'sub-text', formItem: row,
        getValue: function () { return input.value || null; },
        setValue: function (val) {
          if (!val || input.value === val) return;
          setNativeValue(input, val);
          triggerReactiveChange(input);
        }
      });
    });
  }

  // ========================= 保存 =========================

  function collectFormData() {
    var data = {};
    var fields = scanFields();
    fields.forEach(function (f) {
      try {
        var val = f.getValue();
        if (val !== null && val !== undefined && val !== '') data[f.key] = val;
      } catch (e) { /* ignore */ }
    });
    return data;
  }

  function saveDraft(silent) {
    var key = getDraftKey();
    var data = collectFormData();
    if (Object.keys(data).length === 0) {
      if (!silent) showToastMsg('⚠️ 未检测到可保存的表单内容', 'warning');
      return Promise.resolve();
    }

    var entry = {
      url: window.location.href,
      title: document.title,
      data: data,
      savedAt: Date.now(),
      fieldCount: Object.keys(data).length,
    };

    var obj = {};
    obj[key] = entry;
    return storageSet(obj).then(function () {
      // 自动保存（静默模式）不弹 toast，避免用户填表过程中被频繁打扰；
      // 只有用户主动点悬浮球「保存草稿」按钮时才提示保存结果
      if (!silent) showToastMsg('✅ 草稿已保存（' + entry.fieldCount + ' 个字段）', 'success');
    }).catch(function () {
      if (!silent) showToastMsg('❌ 草稿保存失败（存储空间不足或隐私模式）', 'error');
    });
  }

  // ========================= 恢复 =========================

  function isAsyncField(type) {
    return ['single-select', 'multi-select', 'sub-single-select', 'sub-multi-select'].indexOf(type) !== -1;
  }

  function isKeyMatch(savedKey, curKey) {
    var savedTitle = extractTitle(savedKey);
    var curTitle = extractTitle(curKey);
    if (!savedTitle || !curTitle) return false;
    var s = savedTitle.slice(0, 30);
    var c = curTitle.slice(0, 30);
    return s === c || curTitle.indexOf(s) !== -1 || savedTitle.indexOf(c) !== -1;
  }

  function extractTitle(key) {
    var prefixes = [
      'fid:radio:', 'fid:date:', 'fid:multi:', 'fid:single:', 'fid:image:',
      'fid:sub-radio:', 'fid:sub-date:', 'fid:sub-multi:', 'fid:sub-single:',
      'fid:sub-image:', 'fid:sub-text:', 'fid:text:',
      'radio:title:', 'text:title:', 'date:title:', 'multi:title:',
      'single:title:', 'image:title:', 'title:'
    ];
    for (var i = 0; i < prefixes.length; i++) {
      if (key.indexOf(prefixes[i]) === 0) return key.slice(prefixes[i].length);
    }
    return null;
  }

  function restoreOneRound(draftData, fieldMap) {
    var restoredCount = 0;
    var hintFields = [];
    var unmatched = [];
    var asyncEntries = [];
    var syncEntries = [];

    Object.keys(draftData).forEach(function (savedKey) {
      if (savedKey.indexOf(':_rowCount') !== -1) return;
      var savedVal = draftData[savedKey];
      var field = fieldMap.get(savedKey);
      if (!field) {
        fieldMap.forEach(function (fv, fk) {
          if (!field && isKeyMatch(savedKey, fk)) field = fv;
        });
      }
      if (!field) { unmatched.push(savedKey); return; }
      if (isAsyncField(field.type)) {
        asyncEntries.push({ savedKey: savedKey, savedVal: savedVal, field: field });
      } else {
        syncEntries.push({ savedKey: savedKey, savedVal: savedVal, field: field });
      }
    });

    syncEntries.forEach(function (entry) {
      try {
        var result = entry.field.setValue(entry.savedVal);
        if (result === 'hint') hintFields.push({ field: entry.field, savedVal: entry.savedVal });
        else if (result !== false && result !== undefined) restoredCount++;
      } catch (e) {
        unmatched.push(entry.savedKey);
      }
    });

    function processAsync(idx) {
      if (idx >= asyncEntries.length) return Promise.resolve();
      var entry = asyncEntries[idx];
      var resultOrPromise;
      try {
        resultOrPromise = entry.field.setValue(entry.savedVal);
      } catch (e) {
        hintFields.push({ field: entry.field, savedVal: entry.savedVal });
        return processAsync(idx + 1);
      }
      var p = (resultOrPromise && typeof resultOrPromise.then === 'function') ? resultOrPromise : Promise.resolve(resultOrPromise);
      return p.then(function (result) {
        if (result === 'hint') {
          hintFields.push({ field: entry.field, savedVal: entry.savedVal });
        } else if (result === true) {
          restoredCount++;
        } else if (result && result.partialHint) {
          restoredCount += result.successCount || 0;
          hintFields.push({ field: entry.field, savedVal: { tags: result.failedTags } });
        } else if (result !== false) {
          restoredCount++;
        }
      }).catch(function () {
        hintFields.push({ field: entry.field, savedVal: entry.savedVal });
      }).then(function () { return processAsync(idx + 1); });
    }

    return processAsync(0).then(function () {
      return { restored: restoredCount, hints: hintFields, unmatched: unmatched };
    });
  }

  function restoreSubFormRows(draftData) {
    var subFormInfos = findSubFormInfo();

    function processOne(idx) {
      if (idx >= subFormInfos.length) return Promise.resolve();
      var sfInfo = subFormInfos[idx];
      var sfFieldId = getFieldIdFromFiber(sfInfo.container, ['JMSubForm', 'JMTable'], 20);
      var sfKeyPrefix = sfFieldId ? ('fid:subform:' + sfFieldId) : ('subform:idx:' + idx);
      var rowCountKey = sfKeyPrefix + ':_rowCount';
      var savedRowCount = draftData[rowCountKey];

      var needed = -1;
      if (savedRowCount !== undefined && savedRowCount !== null) {
        needed = savedRowCount;
      } else {
        var maxRow = -1;
        Object.keys(draftData).forEach(function (sk) {
          if (sk.indexOf(sfKeyPrefix + ':row') === 0) {
            var m = sk.match(/:row(\d+):/);
            if (m) {
              var rowNum = parseInt(m[1], 10);
              if (rowNum > maxRow) maxRow = rowNum;
            }
          }
        });
        if (maxRow >= 0) needed = maxRow + 1;
      }

      if (needed > sfInfo.rowCount && sfInfo.addButton) {
        var remaining = needed - sfInfo.rowCount;
        function addOne() {
          if (remaining <= 0) return Promise.resolve();
          remaining--;
          return clickAddRow(sfInfo.addButton, sfInfo.container).then(addOne);
        }
        return addOne().then(function () { return processOne(idx + 1); });
      }
      return processOne(idx + 1);
    }

    return processOne(0);
  }

  function restoreDraft() {
    var key = getDraftKey();

    return storageGet(key).then(function (res) {
      var draft = res[key];
      if (!draft || !draft.data || Object.keys(draft.data).length === 0) return false;
      if (Date.now() - draft.savedAt > CONFIG.MAX_DRAFT_AGE_MS) return false;

      isRestoring = true;

      var fields = scanFields();
      var fieldMap = new Map();
      fields.forEach(function (f) { fieldMap.set(f.key, f); });

      var radioKeys = new Set();
      Object.keys(draft.data).forEach(function (sk) {
        if (sk.indexOf(':_rowCount') !== -1) return;
        var f = fieldMap.get(sk);
        if (f && f.type === 'radio-group') {
          radioKeys.add(sk);
          try { f.setValue(draft.data[sk]); } catch (e) { /* ignore */ }
        }
      });

      return sleep(1200)
        .then(function () { return restoreSubFormRows(draft.data); })
        .then(function () { return sleep(CONFIG.SUBFORM_ROW_ADD_DELAY); })
        .then(function () {
          fields = scanFields();
          fieldMap = new Map();
          fields.forEach(function (f) { fieldMap.set(f.key, f); });

          var remainingData = {};
          Object.keys(draft.data).forEach(function (sk) {
            if (!radioKeys.has(sk) && sk.indexOf(':_rowCount') === -1) remainingData[sk] = draft.data[sk];
          });

          return restoreOneRound(remainingData, fieldMap);
        })
        .then(function (round2) {
          isRestoring = false;
          var totalRestored = radioKeys.size + round2.restored;
          var hintFields = round2.hints.slice();

          if (round2.unmatched.length === 0) {
            return finishRestore(totalRestored, hintFields, draft, key);
          }

          return sleep(1500).then(function () {
            isRestoring = true;
            var fields3 = scanFields();
            var fieldMap3 = new Map();
            fields3.forEach(function (f) { fieldMap3.set(f.key, f); });

            var round3Data = {};
            round2.unmatched.forEach(function (sk) {
              if (draft.data[sk] !== undefined) round3Data[sk] = draft.data[sk];
            });

            return restoreOneRound(round3Data, fieldMap3).then(function (round3) {
              isRestoring = false;
              totalRestored += round3.restored;
              hintFields = hintFields.concat(round3.hints);
              return finishRestore(totalRestored, hintFields, draft, key);
            });
          });
        });
    });
  }

  function finishRestore(totalRestored, hintFields, draft, key) {
    if (hintFields.length > 0) {
      showRestoreHint(hintFields, draft.savedAt);
    }
    if (totalRestored > 0 || hintFields.length > 0) {
      var d = new Date(draft.savedAt);
      var timeStr = pad(d.getMonth() + 1) + '-' + pad(d.getDate()) + ' ' + pad(d.getHours()) + ':' + pad(d.getMinutes());
      var hintMsg = hintFields.length > 0 ? ('，' + hintFields.length + ' 个字段无法自动恢复') : '';
      showToastMsg('📋 已恢复 ' + totalRestored + ' 个字段' + hintMsg + '（草稿保存于 ' + timeStr + '）', 'info');
      return true;
    }
    showToastMsg('📭 未找到可恢复的草稿', 'warning');
    return false;
  }

  function clearDraft() {
    var key = getDraftKey();
    return storageRemove(key).then(function () {
      document.querySelectorAll('.fdm-img-fallback').forEach(function (el) { el.remove(); });
      var hintEl = document.getElementById('fdm-hint');
      if (hintEl) hintEl.remove();
      showToastMsg('🗑️ 草稿已清除', 'info');
    });
  }

  // ========================= 恢复提示 UI =========================

  function escHtml(str) {
    return String(str || '')
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  }

  function showRestoreHint(hintFields, savedAt) {
    var old = document.getElementById('fdm-hint');
    if (old) old.remove();

    var el = document.createElement('div');
    el.id = 'fdm-hint';

    var d = new Date(savedAt);
    var timeStr = pad(d.getMonth() + 1) + '-' + pad(d.getDate()) + ' ' + pad(d.getHours()) + ':' + pad(d.getMinutes());

    var html = '<div class="fdm-hint-header">' +
      '<span class="fdm-hint-title">⚠️ 以下内容需手动重选</span>' +
      '<span class="fdm-hint-sub">（草稿 ' + timeStr + '）</span>' +
      '<button class="fdm-hint-close">✕</button></div><div class="fdm-hint-list">';

    hintFields.forEach(function (item) {
      var field = item.field, savedVal = item.savedVal;
      var title = field.formItem ? (getFieldTitle(field.formItem) || field.key).slice(0, 40) : field.key.slice(0, 40);

      if ((field.type === 'multi-select' || field.type === 'sub-multi-select') && savedVal && savedVal.tags) {
        html += '<div class="fdm-hint-item"><div class="fdm-hint-item-title">👥 ' + escHtml(title) + '</div><div class="fdm-hint-tags">';
        savedVal.tags.forEach(function (t) { html += '<span class="fdm-hint-tag">' + escHtml(t) + '</span>'; });
        html += '</div></div>';
      } else if ((field.type === 'single-select' || field.type === 'sub-single-select') && savedVal) {
        var label = savedVal.label || String(savedVal);
        html += '<div class="fdm-hint-item"><div class="fdm-hint-item-title">🔗 ' + escHtml(title) + '</div>' +
          '<div class="fdm-hint-tags"><span class="fdm-hint-tag">' + escHtml(label) + '</span></div></div>';
      }
    });

    html += '</div>';
    el.innerHTML = html;
    el.querySelector('.fdm-hint-close').addEventListener('click', function () { el.remove(); });
    document.body.appendChild(el);
  }

  // ========================= Toast =========================

  function showToastMsg(message, type) {
    if (toastEl) { toastEl.remove(); toastEl = null; }
    toastEl = document.createElement('div');
    toastEl.id = 'fdm-toast';
    toastEl.className = 'fdm-toast-' + (type || 'info');
    toastEl.textContent = message;
    document.body.appendChild(toastEl);
    requestAnimationFrame(function () { toastEl && toastEl.classList.add('fdm-toast-show'); });
    setTimeout(function () {
      if (!toastEl) return;
      toastEl.classList.remove('fdm-toast-show');
      setTimeout(function () { if (toastEl) { toastEl.remove(); toastEl = null; } }, 400);
    }, 3000);
  }

  // ========================= 悬浮工具条 UI =========================

  function injectStyles() {
    if (document.getElementById('fdm-style')) return;
    var style = document.createElement('style');
    style.id = 'fdm-style';
    style.textContent = [
      '#fdm-bar{position:fixed;bottom:20px;right:16px;z-index:2147483647;',
      'display:flex;flex-direction:column;align-items:flex-end;gap:8px;',
      'font-family:-apple-system,BlinkMacSystemFont,"PingFang SC","Microsoft YaHei",sans-serif;}',
      '#fdm-bar.fdm-collapsed .fdm-panel{display:none;}',
      '.fdm-panel{display:flex;flex-direction:column;gap:6px;background:rgba(30,30,40,0.94);',
      'padding:10px;border-radius:14px;box-shadow:0 6px 24px rgba(0,0,0,0.3);backdrop-filter:blur(8px);min-width:150px;}',
      '.fdm-btn{display:flex;align-items:center;gap:6px;padding:10px 12px;border-radius:10px;border:none;',
      'font-size:13px;font-weight:500;cursor:pointer;color:#fff;background:rgba(255,255,255,0.12);',
      'transition:background 0.15s;white-space:nowrap;}',
      '.fdm-btn:active{background:rgba(255,255,255,0.25);}',
      '.fdm-btn-save{background:#2563eb;}',
      '.fdm-btn-restore{background:#16a34a;}',
      '.fdm-btn-clear{background:rgba(220,38,38,0.85);}',
      '.fdm-fab{width:48px;height:48px;border-radius:50%;background:linear-gradient(135deg,#2563eb,#1d4ed8);',
      'display:flex;align-items:center;justify-content:center;font-size:22px;color:#fff;border:none;',
      'box-shadow:0 4px 16px rgba(37,99,235,0.4);cursor:pointer;position:relative;}',
      '.fdm-fab.fdm-fab-pulse{animation:fdm-pulse 1s ease-out 3;}',
      '@keyframes fdm-pulse{0%{box-shadow:0 4px 16px rgba(37,99,235,0.4),0 0 0 0 rgba(37,99,235,0.6);}',
      '70%{box-shadow:0 4px 16px rgba(37,99,235,0.4),0 0 0 18px rgba(37,99,235,0);}',
      '100%{box-shadow:0 4px 16px rgba(37,99,235,0.4),0 0 0 0 rgba(37,99,235,0);}}',
      '#fdm-toast{position:fixed;top:16px;left:50%;transform:translateX(-50%) translateY(-20px);',
      'padding:10px 18px;border-radius:8px;font-family:-apple-system,BlinkMacSystemFont,"PingFang SC",sans-serif;',
      'font-size:13px;font-weight:500;color:#fff;box-shadow:0 4px 20px rgba(0,0,0,0.2);z-index:2147483647;',
      'opacity:0;transition:opacity .3s ease,transform .3s ease;pointer-events:none;max-width:86vw;text-align:center;}',
      '#fdm-toast.fdm-toast-show{opacity:1;transform:translateX(-50%) translateY(0);}',
      '#fdm-toast.fdm-toast-success{background:linear-gradient(135deg,#16a34a,#15803d);}',
      '#fdm-toast.fdm-toast-info{background:linear-gradient(135deg,#2563eb,#1d4ed8);}',
      '#fdm-toast.fdm-toast-warning{background:linear-gradient(135deg,#d97706,#b45309);}',
      '#fdm-toast.fdm-toast-error{background:linear-gradient(135deg,#dc2626,#b91c1c);}',
      '.fdm-img-fallback{margin:6px 0 10px;padding:8px 10px;background:#fffbeb;border:1px dashed #f4c979;border-radius:8px;',
      'font-family:-apple-system,BlinkMacSystemFont,"PingFang SC",sans-serif;}',
      '.fdm-if-header{font-size:11px;font-weight:600;color:#92620a;margin-bottom:6px;}',
      '.fdm-if-list{display:flex;flex-wrap:wrap;gap:6px;}',
      '.fdm-if-thumb-link{display:block;line-height:0;border-radius:6px;overflow:hidden;border:1px solid #f4c979;}',
      '.fdm-if-thumb{width:56px;height:56px;object-fit:cover;display:block;background:#fff3d6;}',
      '#fdm-hint{position:fixed;bottom:90px;right:16px;width:280px;max-width:88vw;max-height:55vh;overflow-y:auto;',
      'background:#fff;border:1px solid #e5e7eb;border-radius:12px;box-shadow:0 8px 32px rgba(0,0,0,0.15);',
      'font-family:-apple-system,BlinkMacSystemFont,"PingFang SC",sans-serif;font-size:12px;z-index:2147483646;}',
      '.fdm-hint-header{display:flex;align-items:center;gap:6px;padding:10px 12px;',
      'background:linear-gradient(135deg,#f59e0b,#d97706);color:#fff;border-radius:12px 12px 0 0;font-weight:600;font-size:12px;}',
      '.fdm-hint-title{flex:1;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;}',
      '.fdm-hint-sub{font-size:11px;opacity:.85;white-space:nowrap;}',
      '.fdm-hint-close{width:20px;height:20px;background:rgba(255,255,255,.2);border:none;border-radius:50%;',
      'color:#fff;font-size:11px;cursor:pointer;flex-shrink:0;}',
      '.fdm-hint-list{padding:8px 0;}',
      '.fdm-hint-item{padding:8px 12px;border-bottom:1px solid #f3f4f6;}',
      '.fdm-hint-item-title{font-weight:600;color:#374151;margin-bottom:6px;font-size:11px;}',
      '.fdm-hint-tags{display:flex;flex-wrap:wrap;gap:4px;}',
      '.fdm-hint-tag{display:inline-block;padding:2px 8px;background:#eff6ff;color:#1d4ed8;',
      'border:1px solid #bfdbfe;border-radius:4px;font-size:11px;font-weight:500;}',
    ].join('');
    document.head.appendChild(style);
  }

  function createBar() {
    var bar = document.createElement('div');
    bar.id = 'fdm-bar';

    var panel = document.createElement('div');
    panel.className = 'fdm-panel';
    panel.innerHTML =
      '<button class="fdm-btn fdm-btn-save" data-act="save">💾 保存草稿</button>' +
      '<button class="fdm-btn fdm-btn-restore" data-act="restore">🔄 恢复草稿</button>' +
      '<button class="fdm-btn fdm-btn-clear" data-act="clear">🗑️ 清除草稿</button>';

    var fab = document.createElement('button');
    fab.className = 'fdm-fab fdm-fab-pulse';
    fab.textContent = '💾';
    fab.title = '表单草稿工具';

    bar.appendChild(panel);
    bar.appendChild(fab);
    document.body.appendChild(bar);

    // 首次出现时脉冲扩散动画播放 3 次（约 3 秒）后自动移除，避免一直闪烁打扰使用
    setTimeout(function () { fab.classList.remove('fdm-fab-pulse'); }, 3200);

    fab.addEventListener('click', function () {
      bar.classList.toggle('fdm-collapsed');
      fab.classList.remove('fdm-fab-pulse');
    });

    panel.addEventListener('click', function (e) {
      var btn = e.target.closest('[data-act]');
      if (!btn) return;
      var act = btn.getAttribute('data-act');
      if (act === 'save') saveDraft();
      if (act === 'restore') restoreDraft();
      if (act === 'clear') {
        if (confirm('确认清除当前页面的草稿？')) clearDraft();
      }
    });
  }

  // ========================= 自动保存监听 =========================
  // 点击书签后自动挂载，不需要用户再点悬浮球上的"保存草稿"按钮。
  // 参考桌面插件版 content.js 的 attachListeners()/debounceSave() 逻辑：
  // 输入/选择变化时防抖保存，页面隐藏或即将卸载时兜底保存一次。

  var autoWatchStarted = false;
  var saveTimer = null;

  function debounceAutoSave() {
    clearTimeout(saveTimer);
    saveTimer = setTimeout(function () {
      if (isRestoring) return; // 恢复过程中触发的 input/change 事件不应该被当成用户编辑而保存
      saveDraft(true); // 静默保存，不打扰用户
    }, 600);
  }

  function startAutoWatch() {
    if (autoWatchStarted) return;
    autoWatchStarted = true;

    document.addEventListener('input', function (e) {
      var tag = e.target && e.target.tagName && e.target.tagName.toLowerCase();
      if (tag === 'input' || tag === 'textarea' || tag === 'select') debounceAutoSave();
    }, true);

    document.addEventListener('change', function (e) {
      var tag = e.target && e.target.tagName && e.target.tagName.toLowerCase();
      if (tag === 'input' || tag === 'textarea' || tag === 'select') debounceAutoSave();
    }, true);

    // Radio / Checkbox / 下拉 Picker 选项 / 图片上传等自定义组件点击后没有原生 input 事件，
    // 需要单独监听点击并延迟一小段时间等组件内部状态更新完成后再保存
    document.addEventListener('click', function (e) {
      var el = e.target;
      if (!el) return;
      if (el.tagName === 'INPUT' && (el.type === 'radio' || el.type === 'checkbox')) {
        setTimeout(debounceAutoSave, 100);
        return;
      }
      if (el.closest && el.closest('label.mtd-prime-radio, .mtd-prime-radio-group-item, [class*="radio"]')) {
        setTimeout(debounceAutoSave, 200);
        return;
      }
      if (el.closest && el.closest('[class*="option"]:not([class*="disabled"])')) {
        setTimeout(debounceAutoSave, 500);
        return;
      }
      if (el.closest && el.closest('.JMUpload, .form-ui-upload, [class*="jm-upload"], [class*="upload"]')) {
        setTimeout(debounceAutoSave, 2000);
        return;
      }
    }, true);

    // 用户切走标签页/锁屏/最小化时兜底保存一次（静默）
    document.addEventListener('visibilitychange', function () {
      if (document.visibilityState === 'hidden') saveDraft(true);
    });

    // 页面即将被关闭/跳转前兜底保存一次（静默，同步执行，尽量赶在页面卸载前完成）
    window.addEventListener('beforeunload', function () { saveDraft(true); });
  }

  // ========================= 初始化 =========================

  try {
    injectStyles();
    createBar();
    startAutoWatch();
    // 点击书签后自动尝试恢复上次草稿，不需要用户再点悬浮球上的"恢复草稿"按钮
    restoreDraft().catch(function (e) {
      console.error('[FormDraftMobile] 自动恢复草稿失败:', e);
    });
  } catch (e) {
    // 兜底：任何初始化异常都要让用户看得到，而不是静默失败（悬浮球不出现且无任何提示）
    try {
      alert('[表单草稿工具] 初始化失败：' + (e && e.message ? e.message : e));
    } catch (e2) { /* ignore */ }
    console.error('[FormDraftMobile] 初始化失败:', e);
  }

})();
