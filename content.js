/**
 * 表单草稿自动保存 - Content Script
 * 针对 kuaida.sankuai.com 快搭平台深度适配（React + 快搭组件库）
 *
 * 支持保存/恢复的组件类型：
 *  - Radio 单选（合格/不合格等）   ✅ 保存+恢复
 *  - 文本输入框 / Textarea         ✅ 保存+恢复
 *  - 日期选择器                    ✅ 保存+恢复
 *  - 多选 Picker（人员等）         ✅ 保存+自动恢复（下拉搜索选择）
 *  - 单选 Picker（关联仓库等）     ✅ 保存+自动恢复（下拉搜索选择）
 *  - 图片上传                      ✅ 保存+自动恢复（Fiber onChange 注入）
 *  - Checkbox                      ✅ 保存+恢复
 *  - 子表单/动态新增行             ✅ 保存行内所有输入+radio+date+picker+image
 *    - 自动点击"新增行"按钮恢复行数
 *    - 行内所有组件类型与主表单一致
 */

(function () {
  'use strict';

  // ========================= 配置 =========================
  const CONFIG = {
    SAVE_DELAY: 600,
    AUTO_SAVE_INTERVAL: 20000,
    STORAGE_KEY_PREFIX: 'form_draft_',
    TOAST_DURATION: 3500,
    RESTORE_INITIAL_DELAY: 1800,   // 页面加载后首次尝试恢复的延迟
    RESTORE_RETRY_INTERVAL: 2000,  // 恢复失败时的重试间隔
    RESTORE_MAX_RETRIES: 25,       // 最大重试次数
    DOM_CHANGE_DELAY: 800,         // DOM变化后延迟尝试恢复
    SUBFORM_ROW_ADD_DELAY: 700,    // 每次新增行后的等待时间
    PICKER_SEARCH_WAIT: 900,       // 搜索后等待下拉渲染时间
    PICKER_CLICK_WAIT: 250,        // 点击选项后等待时间
  };

  // ========================= 状态 =========================
  let saveTimer = null;
  let autoSaveTimer = null;
  let isRestoring = false;
  let observer = null;
  let retryTimer = null;
  let retryCount = 0;
  let toastEl = null;
  let indicatorEl = null;
  let imageHintEl = null;        // 图片/picker 恢复提示卡片（仅在自动恢复失败时显示）
  let hasUnsavedChanges = false;
  let hasRestoredOnce = false;
  let currentDraftKey = null;

  // ========================= 工具函数 =========================

  function pad(n) { return String(n).padStart(2, '0'); }

  function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

  /**
   * 获取元素的 React Fiber 节点
   */
  function getReactFiber(el) {
    if (!el) return null;
    const key = Object.keys(el).find(k =>
      k.startsWith('__reactFiber') || k.startsWith('__reactInternalInstance')
    );
    return key ? el[key] : null;
  }

  /**
   * 向上遍历 Fiber 树，找到第一个 displayName/name 匹配的节点
   */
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

  /**
   * 向上遍历 Fiber 树，找到 memoizedProps 中包含 fieldId 的最近节点
   */
  function findFieldFiber(el, maxDepth = 30) {
    let fiber = getReactFiber(el);
    let depth = 0;
    while (fiber && depth < maxDepth) {
      const p = fiber.memoizedProps;
      if (p && p.fieldId && p.value !== undefined) return fiber;
      fiber = fiber.return;
      depth++;
    }
    return null;
  }

  /**
   * 从 Fiber 中安全提取 fieldId
   */
  function getFieldIdFromFiber(el, componentNames, maxDepth = 20) {
    try {
      const fiber = findFiberByName(el, componentNames, maxDepth);
      if (fiber && fiber.memoizedProps && fiber.memoizedProps.fieldId) {
        return fiber.memoizedProps.fieldId;
      }
    } catch (e) { /* ignore */ }
    return null;
  }

  /**
   * 向上遍历 Fiber 找到含有 onChange 的节点，直接调用以注入数据
   * 这是图片/Picker 自动恢复的核心机制
   */
  function findFiberWithOnChange(el, maxDepth = 40) {
    let fiber = getReactFiber(el);
    let depth = 0;
    while (fiber && depth < maxDepth) {
      const p = fiber.memoizedProps;
      if (p && typeof p.onChange === 'function' && p.fieldId) {
        return fiber;
      }
      fiber = fiber.return;
      depth++;
    }
    return null;
  }

  /**
   * 遍历 Fiber 树，打印所有含有 onChange 的节点信息（调试用）
   * 在 console 中运行后可以看到组件名和 props 结构
   */
  function debugImageFiber(uploadContainer) {
    const candidates = [
      uploadContainer,
      uploadContainer.querySelector('button'),
      uploadContainer.querySelector('input[type="file"]'),
      uploadContainer.querySelector('img'),
      ...Array.from(uploadContainer.querySelectorAll('*')).slice(0, 10),
    ].filter(Boolean);

    for (const el of candidates) {
      let fiber = getReactFiber(el);
      let depth = 0;
      while (fiber && depth < 60) {
        const p = fiber.memoizedProps;
        const t = fiber.type;
        const name = t ? (typeof t === 'string' ? t : (t.displayName || t.name || '')) : '';
        if (p && typeof p.onChange === 'function') {
          console.log('[FormDraft DEBUG] 找到 onChange，组件名:', name,
            '  fieldId:', p.fieldId,
            '  value类型:', Array.isArray(p.value) ? 'array[' + p.value.length + ']' : typeof p.value,
            '  value样例:', JSON.stringify(p.value)?.slice(0, 200));
        }
        fiber = fiber.return;
        depth++;
      }
    }
  }

  /**
   * 找到上传组件的 Fiber onChange，直接注入文件列表
   * 策略：找含有 fieldId 的 onChange（快搭表单字段特征），优先使用
   * 返回 true 表示成功注入
   */
  function injectImageViaFiber(uploadContainer, files) {
    if (!files || files.length === 0) return false;

    try {
      const candidates = [
        uploadContainer,
        uploadContainer.querySelector('button'),
        uploadContainer.querySelector('input[type="file"]'),
        uploadContainer.querySelector('img'),
        uploadContainer.querySelector('[class*="upload"]'),
        uploadContainer.querySelector('[class*="Upload"]'),
        ...Array.from(uploadContainer.querySelectorAll('*')).slice(0, 15),
      ].filter(Boolean);

      // 第一优先级：找有 fieldId 的 onChange（快搭字段级回调）
      for (const el of candidates) {
        let fiber = getReactFiber(el);
        let depth = 0;
        while (fiber && depth < 60) {
          const p = fiber.memoizedProps;
          if (p && p.fieldId && typeof p.onChange === 'function') {
            try {
              p.onChange(files);
              return true;
            } catch (e) { /* try next */ }
          }
          fiber = fiber.return;
          depth++;
        }
      }

      // 第二优先级：找 value 是数组的 onChange（Upload 特征）
      for (const el of candidates) {
        let fiber = getReactFiber(el);
        let depth = 0;
        while (fiber && depth < 60) {
          const p = fiber.memoizedProps;
          if (p && typeof p.onChange === 'function' && Array.isArray(p.value)) {
            try {
              p.onChange(files);
              return true;
            } catch (e) { /* try next */ }
          }
          // onUploadChange 是 antd Upload 的回调
          if (p && typeof p.onUploadChange === 'function') {
            try { p.onUploadChange({ fileList: files }); return true; } catch (e) { /* try next */ }
          }
          fiber = fiber.return;
          depth++;
        }
      }

      // 第三优先级：任何 onChange（含有 fieldId 的第一个）
      for (const el of candidates) {
        let fiber = getReactFiber(el);
        let depth = 0;
        while (fiber && depth < 60) {
          const p = fiber.memoizedProps;
          if (p && typeof p.onChange === 'function' &&
              (p.value === undefined || p.value === null || Array.isArray(p.value))) {
            try {
              p.onChange(files);
              return true;
            } catch (e) { /* try next */ }
          }
          fiber = fiber.return;
          depth++;
        }
      }
    } catch (e) {
      console.warn('[FormDraft] 图片 Fiber 注入失败:', e);
    }
    return false;
  }

  // ========================= Draft Key =========================

  function getDraftKey() {
    const url = new URL(window.location.href);
    const keep = ['procInstId', 'taskId', 'id', 'formId', 'instId'];
    const p = new URLSearchParams();
    keep.forEach(k => {
      if (url.searchParams.has(k)) p.set(k, url.searchParams.get(k));
    });
    const raw = url.origin + url.pathname + (p.toString() ? '?' + p.toString() : '');
    try {
      return CONFIG.STORAGE_KEY_PREFIX + btoa(unescape(encodeURIComponent(raw)));
    } catch (e) {
      return CONFIG.STORAGE_KEY_PREFIX + raw.replace(/[^a-z0-9]/gi, '_').slice(0, 100);
    }
  }

  // ========================= 字段标题获取 =========================

  function getFieldTitle(containerEl) {
    // 快搭专用：.jm-form-label-title
    const titleEl = containerEl.querySelector('.jm-form-label-title');
    if (titleEl) {
      const span = titleEl.querySelector('span:not(.required)') || titleEl;
      const text = span.innerText.trim();
      if (text) return text;
    }
    // 通用 fallback
    const selectors = ['.form-label', 'label', '[class*="label-title"]', '[class*="form-label"]'];
    for (const sel of selectors) {
      const el = containerEl.querySelector(sel);
      if (el) {
        const text = el.innerText.trim();
        if (text) return text;
      }
    }
    return null;
  }

  // ========================= 原生值工具 =========================

  function setNativeValue(el, value) {
    try {
      const proto = el.tagName === 'TEXTAREA'
        ? window.HTMLTextAreaElement.prototype
        : window.HTMLInputElement.prototype;
      const desc = Object.getOwnPropertyDescriptor(proto, 'value');
      if (desc && desc.set) { desc.set.call(el, value); return; }
    } catch (e) { /* fallback */ }
    el.value = value;
  }

  function triggerReactiveChange(el) {
    ['input', 'change'].forEach(type => {
      el.dispatchEvent(new Event(type, { bubbles: true, cancelable: true }));
    });
  }

  // ========================= Picker 自动恢复（核心） =========================

  /**
   * 快搭 Picker 可能的触发器选择器（覆盖多版本快搭组件）
   */
  const PICKER_TRIGGER_SELECTORS = [
    // 快搭 MTD Prime 组件
    '.mtd-prime-select-filter',
    '.mtd-prime-select-selection',
    '.mtd-prime-select-selection__rendered',
    // 快搭 JM 组件
    '.jm-select-selection',
    '.jm-picker-selection',
    // 通用
    '[class*="select-trigger"]',
    '[class*="select-selector"]',
    '[class*="picker-trigger"]',
    'input[readonly]',
  ];

  /**
   * 快搭下拉搜索框选择器
   */
  const PICKER_SEARCH_INPUT_SELECTORS = [
    'input.mtd-prime-input-inner-input',
    'input.mtd-prime-select-filter-input',
    'input[class*="select-input"]',
    'input[class*="search-input"]',
    'input[class*="picker-input"]',
  ];

  /**
   * 已打开的下拉浮层中的搜索框
   */
  const DROPDOWN_SEARCH_SELECTORS = [
    '.mtd-prime-select-dropdown:not([style*="display: none"]) input',
    '.mtd-prime-picker-dropdown:not([style*="display: none"]) input',
    '.jm-select-dropdown:not([style*="display: none"]) input',
    '[class*="select-dropdown"]:not([style*="display: none"]) input',
    '[class*="picker-dropdown"]:not([style*="display: none"]) input',
  ];

  /**
   * 下拉选项选择器（按优先级排序）
   */
  const DROPDOWN_OPTION_SELECTORS = [
    '.mtd-prime-select-dropdown .mtd-prime-select-option:not(.mtd-prime-select-option-disabled)',
    '.mtd-prime-picker-dropdown .mtd-prime-select-option:not(.mtd-prime-select-option-disabled)',
    '.mtd-prime-select-dropdown .mtd-prime-option-item:not([class*="disabled"])',
    '.mtd-prime-picker-dropdown .mtd-prime-option-item:not([class*="disabled"])',
    '.mtd-prime-select-dropdown [class*="option-item"]:not([class*="disabled"])',
    '.jm-select-dropdown .jm-option:not(.jm-option-disabled)',
    '[class*="select-dropdown"]:not([style*="display:none"]) [class*="option"]:not([class*="disabled"])',
    '[class*="picker-dropdown"]:not([style*="display:none"]) [class*="option"]:not([class*="disabled"])',
    '[class*="dropdown-list"] [class*="item"]:not([class*="disabled"])',
    // 快搭人员/关联组件特有
    '[class*="jm-picker"] [class*="option"]:not([class*="disabled"])',
    '[class*="picker-panel"] [class*="item"]:not([class*="disabled"])',
    // 弹窗式选择器
    '.mtd-prime-modal [class*="option"]:not([class*="disabled"])',
    '.mtd-prime-dialog [class*="option"]:not([class*="disabled"])',
  ];

  /**
   * 找到下拉浮层中的搜索框
   */
  function findOpenDropdownInput() {
    for (const sel of DROPDOWN_SEARCH_SELECTORS) {
      try {
        const input = document.querySelector(sel);
        if (input && isVisible(input)) return input;
      } catch (e) { /* ignore */ }
    }
    return null;
  }

  function isVisible(el) {
    if (!el) return false;
    const rect = el.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0;
  }

  /**
   * 在下拉列表中查找并点击匹配选项
   * labelText: 要匹配的文本
   * 返回 true=成功点击
   */
  async function clickDropdownOption(labelText) {
    const text = labelText.trim();

    for (const selector of DROPDOWN_OPTION_SELECTORS) {
      let options;
      try {
        options = document.querySelectorAll(selector);
      } catch (e) { continue; }
      if (options.length === 0) continue;

      // 优先精确匹配
      for (const opt of options) {
        const optText = opt.innerText.trim();
        if (optText === text) {
          opt.click();
          await sleep(CONFIG.PICKER_CLICK_WAIT);
          return true;
        }
      }
      // 次优：包含匹配（选项文本包含搜索词）
      for (const opt of options) {
        const optText = opt.innerText.trim();
        if (optText.includes(text) || text.includes(optText)) {
          opt.click();
          await sleep(CONFIG.PICKER_CLICK_WAIT);
          return true;
        }
      }
    }

    // 最后尝试：找任何可见且文本匹配的元素
    const allVisible = document.querySelectorAll(
      '[class*="option"]:not([class*="disabled"]):not([class*="group"]), ' +
      '[class*="list-item"]:not([class*="disabled"])'
    );
    for (const el of allVisible) {
      if (!isVisible(el)) continue;
      const t = el.innerText.trim();
      if (t === text || t.includes(text)) {
        el.click();
        await sleep(CONFIG.PICKER_CLICK_WAIT);
        return true;
      }
    }

    return false;
  }

  /**
   * 检查 Picker 容器中是否已选中指定文本
   */
  function isAlreadySelected(container, labelText) {
    // 单选已选值
    const selectedEls = container.querySelectorAll(
      '.mtd-prime-select-filter-label, .mtd-prime-select-value-item, ' +
      '.mtd-prime-select-selection-item, [class*="select-value"], ' +
      '[class*="selected-item"]:not([class*="close"]):not([class*="delete"]), ' +
      '.jm-select-selected'
    );
    for (const el of selectedEls) {
      const clone = el.cloneNode(true);
      clone.querySelectorAll('[class*="close"], [class*="delete"], [class*="remove"], i').forEach(e => e.remove());
      if (clone.innerText.trim() === labelText) return true;
    }
    return false;
  }

  /**
   * 打开 Picker 下拉并在其中输入搜索词
   * 返回找到的搜索输入框（或 null）
   */
  async function openPickerAndSearch(container, searchText) {
    // Step 1: 点击触发器打开下拉
    let triggered = false;
    for (const sel of PICKER_TRIGGER_SELECTORS) {
      const trigger = container.querySelector(sel);
      if (trigger && isVisible(trigger)) {
        trigger.click();
        triggered = true;
        break;
      }
    }
    if (!triggered) {
      // 直接点击容器
      container.click();
    }
    await sleep(350);

    // Step 2: 找搜索框（先找容器内，再找浮层）
    let searchInput = null;
    for (const sel of PICKER_SEARCH_INPUT_SELECTORS) {
      const el = container.querySelector(sel);
      if (el && isVisible(el)) { searchInput = el; break; }
    }
    if (!searchInput) {
      searchInput = findOpenDropdownInput();
    }
    if (!searchInput) {
      await sleep(300);
      searchInput = findOpenDropdownInput();
    }

    if (searchInput) {
      searchInput.focus();
      // 先清空
      setNativeValue(searchInput, '');
      triggerReactiveChange(searchInput);
      await sleep(100);
      // 输入搜索词
      setNativeValue(searchInput, searchText);
      triggerReactiveChange(searchInput);
    }

    return searchInput;
  }

  /**
   * 关闭当前打开的下拉（按 Escape）
   */
  function closeDropdown() {
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    document.body.click(); // 点击空白区域关闭
  }

  /**
   * 自动恢复单选 Picker
   * 返回 true=成功, false=失败
   */
  async function autoRestoreSinglePicker(container, labelText) {
    if (!labelText) return false;

    // 已经选中，不需要恢复
    if (isAlreadySelected(container, labelText)) return true;

    try {
      // 打开并搜索
      const searchInput = await openPickerAndSearch(container, labelText);

      // 等待搜索结果渲染
      await sleep(CONFIG.PICKER_SEARCH_WAIT);

      // 尝试点击选项
      let success = await clickDropdownOption(labelText);
      if (success) return true;

      // 再等一次（网络慢/异步加载）
      await sleep(CONFIG.PICKER_SEARCH_WAIT);
      success = await clickDropdownOption(labelText);
      if (success) return true;

      // 如果是没有搜索框的固定选项列表，直接找 container 内
      const inlineOpts = container.querySelectorAll(
        '[class*="option"]:not([class*="disabled"]), [class*="item"]:not([class*="disabled"])'
      );
      for (const opt of inlineOpts) {
        if (!isVisible(opt)) continue;
        if (opt.innerText.trim() === labelText) {
          opt.click();
          await sleep(CONFIG.PICKER_CLICK_WAIT);
          return true;
        }
      }

      // 关闭下拉并返回失败
      closeDropdown();
      return false;
    } catch (e) {
      console.warn('[FormDraft] 单选 Picker 恢复失败:', e);
      closeDropdown();
      return false;
    }
  }

  /**
   * 自动恢复多选 Picker：逐个搜索并选择每个 tag
   * 返回 { success: number, failed: string[] }
   */
  async function autoRestoreMultiPicker(container, tags) {
    if (!tags || tags.length === 0) return { success: 0, failed: [] };

    const successTags = [];
    const failedTags = [];

    for (const tag of tags) {
      // 已选中，跳过
      const alreadySelected = (() => {
        const tagEls = container.querySelectorAll(
          '.mtd-prime-select-multiple-item:not(.mtd-prime-select-multiple-input), ' +
          '.mtd-prime-select-value-item, [class*="select-tag"]:not([class*="input"]), ' +
          '[class*="selected-tag"], [class*="tag-item"]'
        );
        return Array.from(tagEls).some(el => {
          const clone = el.cloneNode(true);
          clone.querySelectorAll('[class*="close"], [class*="delete"], [class*="remove"], i').forEach(e => e.remove());
          return clone.innerText.trim() === tag;
        });
      })();

      if (alreadySelected) {
        successTags.push(tag);
        continue;
      }

      try {
        // 打开并搜索
        const searchInput = await openPickerAndSearch(container, tag);
        await sleep(CONFIG.PICKER_SEARCH_WAIT);

        let clicked = await clickDropdownOption(tag);
        if (!clicked) {
          await sleep(CONFIG.PICKER_SEARCH_WAIT);
          clicked = await clickDropdownOption(tag);
        }

        if (clicked) {
          successTags.push(tag);
          // 清空搜索框，准备下一个
          const inp = searchInput || container.querySelector('input');
          if (inp) {
            setNativeValue(inp, '');
            triggerReactiveChange(inp);
          }
          await sleep(300);
        } else {
          failedTags.push(tag);
          closeDropdown();
          await sleep(200);
        }
      } catch (e) {
        failedTags.push(tag);
        closeDropdown();
        await sleep(200);
      }
    }

    return { success: successTags.length, failed: failedTags };
  }

  // ========================= 图片自动恢复 =========================

  /**
   * 从上传容器中提取已保存的文件信息（保存时调用）
   * 尽量保留原始对象，方便恢复时直接注入
   */
  function getImageFilesFromContainer(container) {
    // 方法1：通用 Fiber 遍历，找到 value 是数组且含 url 的节点
    const candidates = [
      container,
      container.querySelector('button'),
      container.querySelector('input[type="file"]'),
      container.querySelector('[class*="upload"]'),
      container.querySelector('[class*="Upload"]'),
      ...Array.from(container.querySelectorAll('*')).slice(0, 20),
    ].filter(Boolean);

    for (const el of candidates) {
      let fiber = getReactFiber(el);
      let depth = 0;
      while (fiber && depth < 60) {
        const p = fiber.memoizedProps;
        if (p && Array.isArray(p.value) && p.value.length > 0) {
          const first = p.value[0];
          // 判断是图片/文件对象（含 url 或 fileUrl 或 src）
          if (first && (first.url || first.fileUrl || first.src)) {
            // 保存完整原始对象（恢复时直接注入）
            return {
              files: p.value.map(f => ({
                // 关键字段（恢复用）
                uid: f.uid || '',
                url: f.url || f.fileUrl || f.src || '',
                name: f.name || f.fileName || '',
                type: f.type || f.fileType || '',
                status: f.status || 'done',
                // 保留原始对象的所有字段，用于 Fiber 注入
                _raw: f,
              })).filter(f => f.url)
            };
          }
        }
        fiber = fiber.return;
        depth++;
      }
    }

    // 方法2：DOM fallback（img 标签）
    const imgs = container.querySelectorAll('img[src]:not([src=""])');
    if (imgs.length > 0) {
      return {
        files: Array.from(imgs).map(img => ({
          uid: '',
          url: img.src,
          name: img.alt || '',
          type: 'image',
          status: 'done',
          _raw: null,
        }))
      };
    }
    return null;
  }

  /**
   * 判断上传容器内当前是否已经展示了目标图片（避免重复注入/重复渲染兜底预览）
   */
  function uploadContainerHasImage(container, url) {
    if (!url) return false;
    const imgs = container.querySelectorAll('img[src]');
    for (const img of imgs) {
      if (img.src === url || img.getAttribute('src') === url) return true;
    }
    return false;
  }

  /**
   * 一些第三方 React 组件（尤其是子表单/表格行内的图片列，Fiber 结构更深更复杂，
   * 容易匹配到错误的 onChange）在拿到不认识的 onChange 数据结构时，
   * 会在内部渲染阶段抛出异常，被组件自身的错误边界（ErrorBoundary）捕获，
   * 并在原位置展示类似"Image组件渲染出错了" / "组件渲染出错" / "Something went wrong" 的纯文本提示。
   * 这种"崩溃状态"一旦发生，简单地用 innerHTML 做 DOM 快照回滚并不能真正恢复 React 组件的内部状态
   * （真实 DOM 和 React Fiber 树会不一致，后续该组件任何一次重新渲染都可能再次报错甚至扩散），
   * 所以正确的做法是：注入后一旦检测到渲染错误特征文案，就判定为"注入不安全"，
   * 后续同类型容器直接跳过 Fiber 注入、只用只读预览兜底，避免继续触碰组件内部状态。
   */
  //
  // 关键点：ErrorBoundary 触发时，React 往往会把出错的整个子树（可能比 uploadContainer 更大的范围，
  // 例如整个表格单元格/表单项）替换成新的错误提示节点，导致我们手里持有的旧 uploadContainer 引用
  // 直接从文档树上被摘除（detached）。如果只检测这个旧引用自身的 innerText，会因为它已经不是当前
  // 显示的节点而永远读到"无错误"的假阴性结果。因此这里同时做两件事：
  //  1) 判断旧引用是否还在文档树中（isConnected），一旦掉线直接视为异常；
  //  2) 用容器仍然有效时向上找一层稳定的行/表单项范围（不会被 ErrorBoundary 整体替换掉），
  //     在这个更大范围内查找错误文案，覆盖"错误节点只是替换了 uploadContainer 的某个祖先"的情况。
  function containerShowsRenderError(container, scopeContainer) {
    const pattern = /渲染(出错|失败|异常)|组件.*(出错|异常|崩溃)|Something went wrong|Component Error|渲染错误/i;

    if (!container || !container.isConnected) return true;

    const text = (container.innerText || '').trim();
    if (text && pattern.test(text)) return true;

    if (scopeContainer && scopeContainer.isConnected) {
      const scopeText = (scopeContainer.innerText || '').trim();
      if (scopeText && pattern.test(scopeText)) return true;
    }

    return false;
  }

  /**
   * DOM 兜底方案：当 Fiber 注入无法让组件"认领"已上传图片时，
   * 直接在上传容器旁插入一组只读的图片预览（缩略图 + 点击查看原图），
   * 保证草稿中的图片始终"看得见、点得开"，不会因为自动恢复失败而彻底丢失。
   */
  // ErrorBoundary 崩溃时，React 常常会把出错的整个子树（可能大到覆盖 uploadContainer 本身）
  // 替换成新节点，导致旧的 uploadContainer 引用从文档树上被摘除。因此这里额外向上找一层
  // "稳定祖先"：表单项/表格行级别的容器本身几乎不会被图片组件自身的 ErrorBoundary 整体替换掉，
  // 用它来兜底定位降级预览的插入位置和错误检测范围。
  function getStableScopeContainer(uploadContainer) {
    return uploadContainer.closest('.jm-form-item, .jm-sub-form-row, .jm-table-row') || uploadContainer.parentElement;
  }

  function renderFallbackImagePreview(uploadContainer, savedFiles, scopeContainer) {
    if (!savedFiles || savedFiles.length === 0) return;

    const anchor = (uploadContainer && uploadContainer.isConnected) ? uploadContainer : null;
    const mountParent = anchor ? anchor.parentElement : (scopeContainer && scopeContainer.isConnected ? scopeContainer : null);
    if (!mountParent) return;

    // 已存在则先移除旧的，避免重复恢复时堆叠
    const old = mountParent.querySelector(':scope > .form-draft-img-fallback');
    if (old) old.remove();

    const wrap = document.createElement('div');
    wrap.className = 'form-draft-img-fallback';

    const header = document.createElement('div');
    header.className = 'fdif-header';
    header.textContent = `📷 草稿中保留的 ${savedFiles.length} 张图片（需手动重新上传）`;
    wrap.appendChild(header);

    const list = document.createElement('div');
    list.className = 'fdif-list';
    savedFiles.forEach(f => {
      if (!f.url) return;
      const a = document.createElement('a');
      a.href = f.url;
      a.target = '_blank';
      a.rel = 'noopener noreferrer';
      a.className = 'fdif-thumb-link';
      a.title = f.name || '查看原图';

      const img = document.createElement('img');
      img.src = f.url;
      img.alt = f.name || '';
      img.className = 'fdif-thumb';
      img.loading = 'lazy';
      img.addEventListener('error', () => { a.style.display = 'none'; });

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

  /**
   * 记录哪些"字段签名"（fieldId 或标题）已经确认过 Fiber 注入会导致组件渲染崩溃，
   * 一旦确认过，本次页面生命周期内不再对同一字段重复尝试注入，直接走只读预览兜底，
   * 避免每次恢复草稿都重新触发一次组件崩溃。
   */
  const unsafeImageFieldSignatures = new Set();

  function getImageFieldSignature(uploadContainer) {
    const fieldId = getFieldIdFromFiber(
      uploadContainer.querySelector('button') || uploadContainer,
      ['JMImage', 'JMUpload'], 20
    );
    if (fieldId) return 'fid:' + fieldId;
    const formItem = uploadContainer.closest('.jm-form-item, .jm-sub-form-row, .jm-table-row');
    const title = formItem ? getFieldTitle(formItem) : null;
    return title ? 'title:' + title : null;
  }

  /**
   * 尝试通过多种方式自动恢复图片
   * 核心思路：图片已上传到服务器，只需让 React 组件重新"认识"这些文件即可
   * 返回 true=成功（组件已认领）, 'fallback'=已用只读预览兜底展示, false=完全失败
   */
  async function autoRestoreImage(uploadContainer, savedFiles) {
    if (!savedFiles || savedFiles.length === 0) return false;

    const signature = getImageFieldSignature(uploadContainer);
    const scopeContainer = getStableScopeContainer(uploadContainer);

    // 该字段此前已确认注入会导致组件崩溃，本次直接跳过注入，只用只读预览兜底
    if (signature && unsafeImageFieldSignatures.has(signature)) {
      renderFallbackImagePreview(uploadContainer, savedFiles, scopeContainer);
      return 'fallback';
    }

    // 构造注入用的文件对象
    // 优先使用保存的原始对象（_raw），否则重新构造
    const fileObjects = savedFiles.map((f, i) => {
      if (f._raw) return f._raw;
      return {
        uid: f.uid || ('draft_' + Date.now() + '_' + i),
        url: f.url,
        fileUrl: f.url,
        src: f.url,
        name: f.name || f.url.split('/').pop() || '图片',
        fileName: f.name || '',
        type: f.type || 'image/jpeg',
        status: 'done',
        response: { url: f.url },
        thumbUrl: f.url,
      };
    });

    // 方法1：通过 injectImageViaFiber 找 fieldId+onChange
    const ok = injectImageViaFiber(uploadContainer, fileObjects);
    if (ok) {
      // React 从执行 onChange 到状态更新、抛异常、ErrorBoundary 捕获并重新渲染错误 UI，
      // 这一整套流程耗时不固定，单次固定延时判断容易在错误 UI 还没渲染出来之前就完成了检测，
      // 造成漏判。这里改为多次轮询探测，只要在窗口期内任意一次检测到崩溃迹象就立即降级。
      const checkAttempts = [200, 400, 700, 1100];
      for (let i = 0; i < checkAttempts.length; i++) {
        await sleep(i === 0 ? checkAttempts[0] : checkAttempts[i] - checkAttempts[i - 1]);

        if (containerShowsRenderError(uploadContainer, scopeContainer)) {
          console.warn('[FormDraft] 图片注入导致组件渲染异常，已记录该字段并改用只读预览兜底:', signature);
          if (signature) unsafeImageFieldSignatures.add(signature);
          renderFallbackImagePreview(uploadContainer, savedFiles, scopeContainer);
          showToastMsg('⚠️ 「' + (getFieldTitle(scopeContainer || uploadContainer) || '图片') + '」自动恢复导致组件异常，已改为只读预览，建议刷新页面后手动重新上传', 'warning');
          return 'fallback';
        }
      }

      // 验证：DOM 中是否真的出现了图片，Fiber 调用成功不代表组件一定接受了该值
      const allShown = savedFiles.every(f => uploadContainerHasImage(uploadContainer, f.url));
      if (allShown) return true;
      // 部分/全部未在 DOM 中体现，追加只读预览兜底，保证图片不丢失
      renderFallbackImagePreview(uploadContainer, savedFiles, scopeContainer);
      return 'fallback';
    }

    // 方法2：Fiber 注入彻底失败，直接用只读预览兜底，保证图片始终可见可查看
    renderFallbackImagePreview(uploadContainer, savedFiles, scopeContainer);
    return 'fallback';
  }

  // ========================= 快搭子表单/表格识别 =========================

  /**
   * 查找子表单容器和"新增行"按钮
   * 返回数组
   */
  function findSubFormInfo() {
    const results = [];
    document.querySelectorAll('.jm-sub-form, .jm-table, [class*="sub-form"], [class*="subForm"]').forEach(sf => {
      // 避免重复：只处理最顶层（不在另一个子表单内部）
      if (sf.closest('.jm-sub-form-row, .jm-table-row, .jm-sub-form-item')) return;

      const addButton = sf.querySelector(
        'button[class*="add"], button[class*="Add"], ' +
        '.jm-sub-form-add, .jm-table-add, ' +
        '[class*="add-row"], [class*="addRow"], ' +
        'button:has(> [class*="plus"]), button:has(> [class*="Add"])'
      );
      const rows = sf.querySelectorAll('.jm-sub-form-row, .jm-table-row, .jm-sub-form-item');
      results.push({
        container: sf,
        addButton: addButton || null,
        rows: Array.from(rows),
        rowCount: rows.length,
      });
    });
    return results;
  }

  /**
   * 点击"新增行"按钮，等待新行出现
   */
  async function clickAddRow(addButton, container) {
    if (!addButton) return null;
    const beforeCount = container.querySelectorAll('.jm-sub-form-row, .jm-table-row, .jm-sub-form-item').length;
    addButton.click();
    await sleep(CONFIG.SUBFORM_ROW_ADD_DELAY);
    const allRows = container.querySelectorAll('.jm-sub-form-row, .jm-table-row, .jm-sub-form-item');
    if (allRows.length > beforeCount) {
      return allRows[allRows.length - 1];
    }
    return null;
  }

  // ========================= 字段扫描（核心） =========================

  /**
   * 扫描页面所有可保存字段，返回字段描述对象数组
   */
  function scanFields() {
    const fields = [];
    const coveredInputs = new Set();

    // -------- 快搭 .jm-form-item 容器 --------
    document.querySelectorAll('.jm-form-item').forEach((item, idx) => {
      const title = getFieldTitle(item);
      const baseKey = title ? ('title:' + title) : ('jm-idx:' + idx);

      // 跳过子表单/表格行内的 form-item（由子表单扫描处理）
      if (item.closest('.jm-sub-form-row, .jm-table-row, .jm-sub-form-item')) return;

      // 1. Radio 组（合格/不合格）
      const radioGroup = item.querySelector(
        '.mtd-prime-radio-group, .jmselect-radio-group'
      );
      if (radioGroup) {
        const radioInputs = Array.from(
          radioGroup.querySelectorAll('input.mtd-prime-radio-input, input[type="radio"]')
        );
        if (radioInputs.length > 0) {
          radioInputs.forEach(r => coveredInputs.add(r));
          const fieldId = getFieldIdFromFiber(radioInputs[0], ['RadioGroup'], 15);

          fields.push({
            key: fieldId ? ('fid:radio:' + fieldId) : ('radio:' + baseKey),
            type: 'radio-group',
            formItem: item,
            radioGroup,
            fieldId,

            getValue() {
              try {
                const fiber = findFiberByName(radioInputs[0], ['RadioGroup'], 15);
                if (fiber && fiber.memoizedProps) {
                  const p = fiber.memoizedProps;
                  const v = p.value;
                  if (v !== null && v !== undefined && v !== '') {
                    const checkedInput = radioGroup.querySelector('input:checked');
                    if (checkedInput) {
                      const lbl = checkedInput.closest('label.mtd-prime-radio');
                      const lt = lbl && lbl.querySelector('.mtd-prime-radio-label');
                      if (lt) return { fiberValue: String(v), labelText: lt.innerText.trim() };
                    }
                    return { fiberValue: String(v), labelText: String(v) };
                  }
                }
              } catch (e) { /* fallback */ }

              const checkedInput = radioGroup.querySelector('input:checked');
              if (!checkedInput) return null;
              const lbl = checkedInput.closest('label.mtd-prime-radio, .mtd-prime-radio');
              if (!lbl) return null;
              const lt = lbl.querySelector('.mtd-prime-radio-label') || lbl;
              return { labelText: lt.innerText.trim() };
            },

            setValue(savedVal) {
              if (!savedVal) return false;
              const labelText = typeof savedVal === 'object'
                ? (savedVal.labelText || savedVal.label || null)
                : String(savedVal);
              if (!labelText) return false;

              const labels = item.querySelectorAll(
                'label.mtd-prime-radio, .mtd-prime-radio-group-item'
              );
              let found = false;
              labels.forEach(lbl => {
                const lt = lbl.querySelector('.mtd-prime-radio-label');
                const text = (lt ? lt.innerText : lbl.innerText).trim();
                if (text === labelText) {
                  const radioInput = lbl.querySelector('input[type="radio"]');
                  if (radioInput && !radioInput.checked) {
                    lbl.click();
                    setTimeout(() => {
                      if (!radioInput.checked) {
                        radioInput.checked = true;
                        ['input', 'change'].forEach(t =>
                          radioInput.dispatchEvent(new Event(t, { bubbles: true }))
                        );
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
      const datePicker = item.querySelector('.mtd-prime-date-picker');
      if (datePicker) {
        const dateInput = datePicker.querySelector('input.mtd-prime-input-inner-input');
        if (dateInput) {
          coveredInputs.add(dateInput);
          const fieldId = getFieldIdFromFiber(dateInput, ['JMDate', 'DatePicker'], 20);

          fields.push({
            key: fieldId ? ('fid:date:' + fieldId) : ('date:' + baseKey),
            type: 'datepicker',
            element: dateInput,
            formItem: item,
            fieldId,

            getValue: () => {
              const displayVal = dateInput.value;
              let timestampVal = null;
              try {
                const fiber = findFieldFiber(dateInput);
                if (fiber && fiber.memoizedProps.value) timestampVal = fiber.memoizedProps.value;
              } catch (e) { /* ignore */ }
              if (!displayVal) return null;
              return { display: displayVal, timestamp: timestampVal };
            },

            setValue(savedVal) {
              const display = typeof savedVal === 'object' ? savedVal.display : String(savedVal);
              if (!display) return;
              if (dateInput.value === display) return;
              dateInput.focus();
              setNativeValue(dateInput, display);
              triggerReactiveChange(dateInput);
              setTimeout(() => {
                dateInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
                dateInput.blur();
              }, 100);
            }
          });
          return;
        }
      }

      // 3. 多选 Picker
      const multiSelect = item.querySelector('.mtd-prime-select.mtd-prime-select-multiple, .mtd-prime-picker-multiple');
      if (multiSelect) {
        const fieldId = getFieldIdFromFiber(
          multiSelect.querySelector('input') || multiSelect,
          ['Picker', 'JMPeople', 'JMSelect'], 20
        );

        const getSelectedTags = () => {
          const tagEls = multiSelect.querySelectorAll(
            '.mtd-prime-select-multiple-item:not(.mtd-prime-select-multiple-input), ' +
            '.mtd-prime-select-value-item, [class*="select-tag"]:not([class*="input"])'
          );
          const tags = [];
          tagEls.forEach(t => {
            const clone = t.cloneNode(true);
            clone.querySelectorAll('[class*="close"], [class*="delete"], i.mtd-prime-icon').forEach(e => e.remove());
            const text = clone.innerText.trim();
            if (text) tags.push(text);
          });
          return tags;
        };

        fields.push({
          key: fieldId ? ('fid:multi:' + fieldId) : ('multi:' + baseKey),
          type: 'multi-select',
          formItem: item,
          container: multiSelect,
          fieldId,

          getValue() {
            const tags = getSelectedTags();
            try {
              const anyEl = multiSelect.querySelector('input') || multiSelect;
              const fiber = findFiberByName(anyEl, ['Picker', 'JMPeople', 'JMSelect'], 20);
              if (fiber && fiber.memoizedProps && fiber.memoizedProps.value) {
                const v = fiber.memoizedProps.value;
                if (Array.isArray(v) && v.length > 0) {
                  const fiberTags = v.map(item =>
                    item.label || item.name || item.text || String(item)
                  ).filter(Boolean);
                  if (fiberTags.length > 0) {
                    return { tags: fiberTags.length >= tags.length ? fiberTags : tags };
                  }
                }
              }
            } catch (e) { /* fallback */ }
            return tags.length > 0 ? { tags } : null;
          },

          setValue(savedVal) {
            const tags = savedVal && savedVal.tags ? savedVal.tags : null;
            if (!tags || tags.length === 0) return false;
            return autoRestoreMultiPicker(multiSelect, tags).then(({ success, failed }) => {
              if (failed.length > 0) {
                multiSelect.setAttribute('data-draft-tags', failed.join('|'));
                return { partialHint: true, failedTags: failed, successCount: success };
              }
              return success > 0 ? true : false;
            });
          }
        });
        multiSelect.querySelectorAll('input').forEach(i => coveredInputs.add(i));
        return;
      }

      // 4. 单选 Picker
      const singleSelectInItem = item.querySelector('.mtd-prime-select:not(.mtd-prime-select-multiple)');
      if (singleSelectInItem) {
        const fieldId = getFieldIdFromFiber(
          singleSelectInItem.querySelector('input') || singleSelectInItem,
          ['Picker', 'JMAssociatedRecord', 'JMSelect'], 20
        );

        const getSelectedLabel = () => {
          const labelEl = singleSelectInItem.querySelector(
            '.mtd-prime-select-filter-label, .mtd-prime-select-value-item, ' +
            '.mtd-prime-select-selection-item, [class*="select-value"]'
          );
          if (labelEl) {
            const clone = labelEl.cloneNode(true);
            clone.querySelectorAll('[class*="close"], [class*="delete"]').forEach(e => e.remove());
            return clone.innerText.trim() || null;
          }
          return null;
        };

        fields.push({
          key: fieldId ? ('fid:single:' + fieldId) : ('single:' + baseKey),
          type: 'single-select',
          formItem: item,
          container: singleSelectInItem,
          fieldId,

          getValue() {
            const label = getSelectedLabel();
            try {
              const anyEl = singleSelectInItem.querySelector('input') || singleSelectInItem;
              const fiber = findFiberByName(anyEl, ['Picker', 'JMAssociatedRecord', 'JMSelect'], 20);
              if (fiber && fiber.memoizedProps && fiber.memoizedProps.value) {
                const v = fiber.memoizedProps.value;
                if (v && (v.label || v.name || v.text)) {
                  return { label: v.label || v.name || v.text };
                }
              }
            } catch (e) { /* fallback */ }
            return label ? { label } : null;
          },

          setValue(savedVal) {
            const label = savedVal && savedVal.label
              ? savedVal.label
              : (typeof savedVal === 'string' ? savedVal : null);
            if (!label) return false;
            return autoRestoreSinglePicker(singleSelectInItem, label).then(success => {
              if (!success) {
                singleSelectInItem.setAttribute('data-draft-label', label);
                return 'hint';
              }
              return true;
            });
          }
        });
        singleSelectInItem.querySelectorAll('input').forEach(i => coveredInputs.add(i));
        return;
      }

      // 5. 图片上传
      const uploadContainer = item.querySelector('.JMUpload, .form-ui-upload, [class*="jm-upload"], [class*="jmUpload"]');
      if (uploadContainer) {
        const fieldId = getFieldIdFromFiber(
          uploadContainer.querySelector('button') || uploadContainer,
          ['JMImage', 'JMUpload'], 20
        );

        fields.push({
          key: fieldId ? ('fid:image:' + fieldId) : ('image:' + baseKey),
          type: 'image-upload',
          formItem: item,
          container: uploadContainer,
          fieldId,

          getValue() {
            return getImageFilesFromContainer(uploadContainer);
          },

          setValue(savedVal) {
            if (!savedVal || !savedVal.files || savedVal.files.length === 0) return false;
            return autoRestoreImage(uploadContainer, savedVal.files).then(result => {
              if (result === false) {
                uploadContainer.setAttribute('data-draft-files', JSON.stringify(savedVal.files));
                return 'hint';
              }
              // true=组件已认领，fallback=已用只读预览兜底展示，两者都视为“图片已保留”
              return true;
            });
          }
        });
        return;
      }

      // 6. 普通文本输入框 / Textarea
      const textInputs = item.querySelectorAll(
        'input.mtd-prime-input-inner-input:not([type="file"]):not([type="hidden"]):not([type="radio"]):not([type="checkbox"]), textarea'
      );
      textInputs.forEach((input, iIdx) => {
        if (coveredInputs.has(input)) return;
        coveredInputs.add(input);

        const fieldId = getFieldIdFromFiber(input, ['JMInput', 'JMTextarea', 'Input', 'Textarea'], 15);
        const inputKey = fieldId
          ? ('fid:text:' + fieldId)
          : (baseKey + (textInputs.length > 1 ? ':input' + iIdx : ''));

        fields.push({
          key: 'text:' + inputKey,
          type: 'text',
          element: input,
          formItem: item,
          fieldId,

          getValue: () => input.value || null,

          setValue(val) {
            if (!val || input.value === val) return;
            setNativeValue(input, val);
            triggerReactiveChange(input);
          }
        });
      });
    });

    // -------- 子表单/动态新增行 --------
    const subFormInfos = findSubFormInfo();
    subFormInfos.forEach((sfInfo, sfIdx) => {
      const sfFieldId = getFieldIdFromFiber(sfInfo.container, ['JMSubForm', 'JMTable'], 20);
      const sfKeyPrefix = sfFieldId ? ('fid:subform:' + sfFieldId) : ('subform:idx:' + sfIdx);

      fields.push({
        key: sfKeyPrefix + ':_rowCount',
        type: 'subform-rowcount',
        formItem: sfInfo.container,
        addButton: sfInfo.addButton,

        getValue: () => sfInfo.rowCount,
        setValue(val) { return true; }
      });

      sfInfo.rows.forEach((row, rowIdx) => {
        scanSubFormRow(row, rowIdx, sfKeyPrefix, coveredInputs, fields);
      });
    });

    // -------- 兜底：未被覆盖的 input/textarea --------
    document.querySelectorAll(
      'input:not([type="radio"]):not([type="checkbox"]):not([type="file"])' +
      ':not([type="hidden"]):not([type="submit"]):not([type="button"]), textarea'
    ).forEach((el, globalIdx) => {
      if (coveredInputs.has(el)) return;
      if (el.disabled || el.readOnly) return;
      const ph = el.placeholder || el.name || el.id;
      const key = 'fallback:' + (ph || 'input_' + globalIdx);
      fields.push({
        key,
        type: 'fallback-text',
        element: el,

        getValue: () => el.value || null,
        setValue(val) {
          if (!val || el.value === val) return;
          setNativeValue(el, val);
          triggerReactiveChange(el);
        }
      });
    });

    // -------- 独立 Checkbox --------
    document.querySelectorAll('input[type="checkbox"]').forEach((el, idx) => {
      if (el.disabled || coveredInputs.has(el)) return;
      const parentItem = el.closest('.jm-form-item, .form-item');
      const title = parentItem ? getFieldTitle(parentItem) : null;
      const key = 'checkbox:' + (title ? title + ':' + idx : 'idx:' + idx);
      fields.push({
        key,
        type: 'checkbox',
        element: el,

        getValue: () => (el.checked ? true : null),
        setValue(val) {
          if (el.checked !== !!val) {
            el.click();
            triggerReactiveChange(el);
          }
        }
      });
    });

    return fields;
  }

  /**
   * 扫描子表单行内的所有字段
   */
  function scanSubFormRow(row, rowIdx, sfKeyPrefix, coveredInputs, fields) {
    const rowPrefix = sfKeyPrefix + ':row' + rowIdx + ':';

    // 1. 行内 Radio 组
    row.querySelectorAll('.mtd-prime-radio-group, .jmselect-radio-group').forEach((rg, rgIdx) => {
      const radioInputs = Array.from(rg.querySelectorAll('input[type="radio"]'));
      if (radioInputs.length === 0) return;
      radioInputs.forEach(r => coveredInputs.add(r));

      const fieldId = getFieldIdFromFiber(radioInputs[0], ['RadioGroup'], 15);
      const key = fieldId
        ? ('fid:sub-radio:' + fieldId + ':row' + rowIdx)
        : (rowPrefix + 'radio:' + rgIdx);

      fields.push({
        key,
        type: 'sub-radio',
        formItem: row,
        row,
        fieldId,

        getValue() {
          const checked = rg.querySelector('input:checked');
          if (!checked) return null;
          const lbl = checked.closest('label.mtd-prime-radio');
          const lt = lbl && lbl.querySelector('.mtd-prime-radio-label');
          return lt ? lt.innerText.trim() : null;
        },

        setValue(labelText) {
          if (!labelText) return false;
          let found = false;
          rg.querySelectorAll('label.mtd-prime-radio').forEach(lbl => {
            const lt = lbl.querySelector('.mtd-prime-radio-label');
            if (lt && lt.innerText.trim() === labelText) {
              const ri = lbl.querySelector('input[type="radio"]');
              if (ri && !ri.checked) lbl.click();
              found = true;
            }
          });
          return found;
        }
      });
    });

    // 2. 行内日期选择器
    row.querySelectorAll('.mtd-prime-date-picker').forEach((dp, dpIdx) => {
      const dateInput = dp.querySelector('input.mtd-prime-input-inner-input');
      if (!dateInput) return;
      coveredInputs.add(dateInput);

      const fieldId = getFieldIdFromFiber(dateInput, ['JMDate', 'DatePicker'], 20);
      const key = fieldId
        ? ('fid:sub-date:' + fieldId + ':row' + rowIdx)
        : (rowPrefix + 'date:' + dpIdx);

      fields.push({
        key,
        type: 'sub-datepicker',
        element: dateInput,
        formItem: row,
        row,
        fieldId,

        getValue: () => {
          const displayVal = dateInput.value;
          let timestampVal = null;
          try {
            const fiber = findFieldFiber(dateInput);
            if (fiber && fiber.memoizedProps.value) timestampVal = fiber.memoizedProps.value;
          } catch (e) { /* ignore */ }
          if (!displayVal) return null;
          return { display: displayVal, timestamp: timestampVal };
        },

        setValue(savedVal) {
          const display = typeof savedVal === 'object' ? savedVal.display : String(savedVal);
          if (!display || dateInput.value === display) return;
          dateInput.focus();
          setNativeValue(dateInput, display);
          triggerReactiveChange(dateInput);
          setTimeout(() => {
            dateInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
            dateInput.blur();
          }, 100);
        }
      });
    });

    // 3. 行内多选 Picker
    row.querySelectorAll('.mtd-prime-select.mtd-prime-select-multiple, .mtd-prime-picker-multiple').forEach((ms, msIdx) => {
      const fieldId = getFieldIdFromFiber(
        ms.querySelector('input') || ms,
        ['Picker', 'JMPeople', 'JMSelect'], 20
      );
      const key = fieldId
        ? ('fid:sub-multi:' + fieldId + ':row' + rowIdx)
        : (rowPrefix + 'multi:' + msIdx);

      const getSelectedTags = () => {
        const tagEls = ms.querySelectorAll(
          '.mtd-prime-select-multiple-item:not(.mtd-prime-select-multiple-input), ' +
          '.mtd-prime-select-value-item, [class*="select-tag"]:not([class*="input"])'
        );
        const tags = [];
        tagEls.forEach(t => {
          const clone = t.cloneNode(true);
          clone.querySelectorAll('[class*="close"], [class*="delete"], i.mtd-prime-icon').forEach(e => e.remove());
          const text = clone.innerText.trim();
          if (text) tags.push(text);
        });
        return tags;
      };

      fields.push({
        key,
        type: 'sub-multi-select',
        formItem: row,
        row,
        container: ms,
        fieldId,

        getValue() {
          const tags = getSelectedTags();
          return tags.length > 0 ? { tags } : null;
        },

        setValue(savedVal) {
          const tags = savedVal && savedVal.tags ? savedVal.tags : null;
          if (!tags || tags.length === 0) return false;
          return autoRestoreMultiPicker(ms, tags).then(({ success, failed }) => {
            if (failed.length > 0) {
              ms.setAttribute('data-draft-tags', failed.join('|'));
              return { partialHint: true, failedTags: failed, successCount: success };
            }
            return success > 0 ? true : false;
          });
        }
      });
      ms.querySelectorAll('input').forEach(i => coveredInputs.add(i));
    });

    // 4. 行内单选 Picker
    row.querySelectorAll('.mtd-prime-select:not(.mtd-prime-select-multiple)').forEach((ss, ssIdx) => {
      const fieldId = getFieldIdFromFiber(
        ss.querySelector('input') || ss,
        ['Picker', 'JMAssociatedRecord', 'JMSelect'], 20
      );
      const key = fieldId
        ? ('fid:sub-single:' + fieldId + ':row' + rowIdx)
        : (rowPrefix + 'single:' + ssIdx);

      const getSelectedLabel = () => {
        const labelEl = ss.querySelector(
          '.mtd-prime-select-filter-label, .mtd-prime-select-value-item, ' +
          '.mtd-prime-select-selection-item, [class*="select-value"]'
        );
        if (labelEl) {
          const clone = labelEl.cloneNode(true);
          clone.querySelectorAll('[class*="close"], [class*="delete"]').forEach(e => e.remove());
          return clone.innerText.trim() || null;
        }
        return null;
      };

      fields.push({
        key,
        type: 'sub-single-select',
        formItem: row,
        row,
        container: ss,
        fieldId,

        getValue() {
          const label = getSelectedLabel();
          return label ? { label } : null;
        },

        setValue(savedVal) {
          const label = savedVal && savedVal.label
            ? savedVal.label
            : (typeof savedVal === 'string' ? savedVal : null);
          if (!label) return false;
          return autoRestoreSinglePicker(ss, label).then(success => {
            if (!success) {
              ss.setAttribute('data-draft-label', label);
              return 'hint';
            }
            return true;
          });
        }
      });
      ss.querySelectorAll('input').forEach(i => coveredInputs.add(i));
    });

    // 5. 行内图片上传
    row.querySelectorAll('.JMUpload, .form-ui-upload, [class*="jm-upload"], [class*="jmUpload"]').forEach((uc, ucIdx) => {
      const fieldId = getFieldIdFromFiber(
        uc.querySelector('button') || uc,
        ['JMImage', 'JMUpload'], 20
      );
      const key = fieldId
        ? ('fid:sub-image:' + fieldId + ':row' + rowIdx)
        : (rowPrefix + 'image:' + ucIdx);

      fields.push({
        key,
        type: 'sub-image-upload',
        formItem: row,
        row,
        container: uc,
        fieldId,

        getValue() {
          return getImageFilesFromContainer(uc);
        },

        setValue(savedVal) {
          if (!savedVal || !savedVal.files || savedVal.files.length === 0) return false;
          return autoRestoreImage(uc, savedVal.files).then(result => {
            if (result === false) {
              uc.setAttribute('data-draft-files', JSON.stringify(savedVal.files));
              return 'hint';
            }
            // true=组件已认领，fallback=已用只读预览兜底展示，两者都视为“图片已保留”
            return true;
          });
        }
      });
    });

    // 6. 行内 input/textarea（兜底）
    row.querySelectorAll(
      'input.mtd-prime-input-inner-input:not([type="radio"]):not([type="checkbox"]):not([type="file"]), textarea'
    ).forEach((input, iIdx) => {
      if (coveredInputs.has(input)) return;
      coveredInputs.add(input);

      const fieldId = getFieldIdFromFiber(input, ['JMInput', 'JMTextarea', 'Input', 'Textarea'], 15);
      const key = fieldId
        ? ('fid:sub-text:' + fieldId + ':row' + rowIdx)
        : (rowPrefix + 'input:' + iIdx);

      fields.push({
        key,
        type: 'sub-text',
        element: input,
        formItem: row,
        row,
        fieldId,

        getValue: () => input.value || null,

        setValue(val) {
          if (!val || input.value === val) return;
          setNativeValue(input, val);
          triggerReactiveChange(input);
        }
      });
    });
  }

  // ========================= 保存 =========================

  function collectFormData() {
    const data = {};
    const fields = scanFields();
    fields.forEach(f => {
      try {
        const val = f.getValue();
        if (val !== null && val !== undefined && val !== '') {
          data[f.key] = val;
        }
      } catch (e) { /* ignore */ }
    });
    return data;
  }

  async function saveDraft(showToast = false) {
    if (isRestoring) return;
    const key = getDraftKey();
    const data = collectFormData();
    if (Object.keys(data).length === 0) return;

    const entry = {
      url: window.location.href,
      title: document.title,
      data,
      savedAt: Date.now(),
      fieldCount: Object.keys(data).length,
    };

    try {
      await chrome.storage.local.set({ [key]: entry });
      hasUnsavedChanges = false;
      updateIndicator(entry.savedAt, entry.fieldCount);
      if (showToast) showToastMsg('✅ 草稿已保存（' + entry.fieldCount + ' 个字段）', 'success');
    } catch (e) {
      console.error('[FormDraft] 保存失败:', e);
      if (showToast) showToastMsg('❌ 草稿保存失败', 'error');
    }
  }

  function debounceSave() {
    hasUnsavedChanges = true;
    clearTimeout(saveTimer);
    saveTimer = setTimeout(() => saveDraft(false), CONFIG.SAVE_DELAY);
  }

  // ========================= 恢复 =========================

  /**
   * 判断字段类型是否需要异步恢复（Picker / Image）
   */
  function isAsyncField(type) {
    return ['single-select', 'multi-select', 'sub-single-select', 'sub-multi-select',
            'image-upload', 'sub-image-upload'].includes(type);
  }

  /**
   * 执行单轮恢复：扫描当前所有字段，匹配草稿数据，尝试 setValue
   * - 普通字段同步恢复
   * - Picker/Image 字段异步顺序恢复（防止多个下拉同时打开互相干扰）
   * 返回 { restored, hints, unmatched }
   */
  async function restoreOneRound(draftData, fieldMap) {
    let restoredCount = 0;
    const hintFields = [];
    const unmatched = [];

    const asyncEntries = [];    // Picker / Image（需要 await）
    const syncEntries = [];     // 其他（同步）

    for (const [savedKey, savedVal] of Object.entries(draftData)) {
      if (savedKey.includes(':_rowCount')) continue;

      let field = fieldMap.get(savedKey);
      if (!field) {
        for (const [fk, fv] of fieldMap.entries()) {
          if (isKeyMatch(savedKey, fk)) { field = fv; break; }
        }
      }

      if (!field) {
        unmatched.push(savedKey);
        continue;
      }

      if (isAsyncField(field.type)) {
        asyncEntries.push({ savedKey, savedVal, field });
      } else {
        syncEntries.push({ savedKey, savedVal, field });
      }
    }

    // 先恢复同步字段
    for (const { savedKey, savedVal, field } of syncEntries) {
      try {
        const result = field.setValue(savedVal);
        if (result === 'hint') {
          hintFields.push({ field, savedVal });
        } else if (result !== false && result !== undefined) {
          restoredCount++;
        }
      } catch (e) {
        console.warn('[FormDraft] 恢复字段失败:', savedKey, e);
        unmatched.push(savedKey);
      }
    }

    // 再顺序恢复异步字段（Picker/Image，逐个执行防止下拉干扰）
    for (const { savedKey, savedVal, field } of asyncEntries) {
      try {
        const resultOrPromise = field.setValue(savedVal);
        const result = (resultOrPromise && typeof resultOrPromise.then === 'function')
          ? await resultOrPromise
          : resultOrPromise;

        if (result === 'hint') {
          hintFields.push({ field, savedVal });
        } else if (result === true) {
          restoredCount++;
        } else if (result && result.partialHint) {
          restoredCount += result.successCount || 0;
          hintFields.push({ field, savedVal: { tags: result.failedTags } });
        } else if (result !== false) {
          restoredCount++;
        }
      } catch (e) {
        console.warn('[FormDraft] 恢复异步字段失败:', savedKey, e);
        hintFields.push({ field, savedVal });
      }
    }

    return { restored: restoredCount, hints: hintFields, unmatched };
  }

  /**
   * 恢复子表单行数：如果草稿中保存的行数大于当前页面的行数，
   * 则自动点击"新增行"按钮补齐
   */
  async function restoreSubFormRows(draftData) {
    const subFormInfos = findSubFormInfo();

    for (const sfInfo of subFormInfos) {
      const sfFieldId = getFieldIdFromFiber(sfInfo.container, ['JMSubForm', 'JMTable'], 20);
      const sfKeyPrefix = sfFieldId
        ? ('fid:subform:' + sfFieldId)
        : ('subform:idx:' + subFormInfos.indexOf(sfInfo));

      const rowCountKey = sfKeyPrefix + ':_rowCount';
      const savedRowCount = draftData[rowCountKey];

      let needed = -1;
      if (savedRowCount !== undefined && savedRowCount !== null) {
        needed = savedRowCount;
      } else {
        // 通过行内字段 key 推断最大行号
        let maxRow = -1;
        for (const sk of Object.keys(draftData)) {
          if (sk.startsWith(sfKeyPrefix + ':row')) {
            const match = sk.match(/:row(\d+):/);
            if (match) {
              const rowNum = parseInt(match[1], 10);
              if (rowNum > maxRow) maxRow = rowNum;
            }
          }
        }
        if (maxRow >= 0) needed = maxRow + 1;
      }

      if (needed > sfInfo.rowCount && sfInfo.addButton) {
        for (let i = sfInfo.rowCount; i < needed; i++) {
          await clickAddRow(sfInfo.addButton, sfInfo.container);
        }
      }
    }
  }

  async function restoreDraft() {
    const key = getDraftKey();

    let draft;
    try {
      const res = await chrome.storage.local.get(key);
      draft = res[key];
    } catch (e) { return false; }

    if (!draft || !draft.data || Object.keys(draft.data).length === 0) return false;
    // 72小时内有效
    if (Date.now() - draft.savedAt > 72 * 3600 * 1000) return false;

    isRestoring = true;

    // ========== 第一轮：优先恢复 radio 字段（触发动态字段展开） ==========
    let fields = scanFields();
    let fieldMap = new Map();
    fields.forEach(f => fieldMap.set(f.key, f));

    const radioKeys = new Set();
    for (const [sk, sv] of Object.entries(draft.data)) {
      if (sk.includes(':_rowCount')) continue;
      const f = fieldMap.get(sk);
      if (f && f.type === 'radio-group') {
        radioKeys.add(sk);
        try { f.setValue(sv); } catch (e) { /* ignore */ }
      }
    }

    // ========== 等待动态字段渲染 ==========
    await sleep(1200);

    // ========== 恢复子表单行数 ==========
    await restoreSubFormRows(draft.data);
    await sleep(CONFIG.SUBFORM_ROW_ADD_DELAY);

    // ========== 第二轮：恢复所有非 radio 字段（含 Picker/Image 异步） ==========
    fields = scanFields();
    fieldMap = new Map();
    fields.forEach(f => fieldMap.set(f.key, f));

    const remainingData = {};
    for (const [sk, sv] of Object.entries(draft.data)) {
      if (!radioKeys.has(sk) && !sk.includes(':_rowCount')) {
        remainingData[sk] = sv;
      }
    }

    // ⚠️ 必须 await！restoreOneRound 是 async 函数
    const round2 = await restoreOneRound(remainingData, fieldMap);

    isRestoring = false;

    let totalRestored = radioKeys.size + round2.restored;
    const hintFields = [...round2.hints];

    // ========== 第三轮（可选）：重试未匹配字段 ==========
    if (round2.unmatched.length > 0) {
      await sleep(1500);
      isRestoring = true;

      fields = scanFields();
      fieldMap = new Map();
      fields.forEach(f => fieldMap.set(f.key, f));

      const round3Data = {};
      round2.unmatched.forEach(sk => {
        if (draft.data[sk] !== undefined) round3Data[sk] = draft.data[sk];
      });

      // ⚠️ 必须 await！
      const round3 = await restoreOneRound(round3Data, fieldMap);
      totalRestored += round3.restored;
      hintFields.push(...round3.hints);

      isRestoring = false;
    }

    // 展示无法自动恢复的字段提示（仅限真正失败的）
    if (hintFields.length > 0) {
      showPickerAndImageHint(hintFields, draft.savedAt);
    }

    if (totalRestored > 0 || hintFields.length > 0) {
      hasRestoredOnce = true;
      currentDraftKey = key;
      const d = new Date(draft.savedAt);
      const timeStr = pad(d.getMonth() + 1) + '-' + pad(d.getDate()) +
        ' ' + pad(d.getHours()) + ':' + pad(d.getMinutes());
      const hintMsg = hintFields.length > 0
        ? `，${hintFields.length} 个字段无法自动恢复（见右下角提示）`
        : '';
      showToastMsg(`📋 已恢复 ${totalRestored} 个字段${hintMsg}（草稿保存于 ${timeStr}）`, 'info');
      updateIndicator(draft.savedAt, draft.fieldCount || totalRestored);
      return true;
    }

    return false;
  }

  /**
   * Key 匹配：支持 fieldId 后缀匹配和标题子串匹配
   */
  function isKeyMatch(savedKey, curKey) {
    const savedTitle = extractTitle(savedKey);
    const curTitle = extractTitle(curKey);
    if (!savedTitle || !curTitle) return false;
    const s = savedTitle.slice(0, 30);
    const c = curTitle.slice(0, 30);
    return s === c || curTitle.includes(s) || savedTitle.includes(c);
  }

  function extractTitle(key) {
    const prefixes = [
      'fid:radio:', 'fid:date:', 'fid:multi:', 'fid:single:', 'fid:image:',
      'fid:sub-radio:', 'fid:sub-date:', 'fid:sub-multi:', 'fid:sub-single:',
      'fid:sub-image:', 'fid:sub-text:', 'fid:text:',
      'radio:title:', 'text:title:', 'date:title:', 'multi:title:',
      'single:title:', 'image:title:', 'title:'
    ];
    for (const p of prefixes) {
      if (key.startsWith(p)) return key.slice(p.length);
    }
    return null;
  }

  async function clearDraft() {
    const key = getDraftKey();
    try { await chrome.storage.local.remove(key); } catch (e) { /* ignore */ }
    hasRestoredOnce = false;
    currentDraftKey = null;
    if (indicatorEl) indicatorEl.classList.remove('fdi-visible');
    if (imageHintEl) { imageHintEl.remove(); imageHintEl = null; }
    // 清除页面上内嵌的图片兜底预览
    document.querySelectorAll('.form-draft-img-fallback').forEach(el => el.remove());
    showToastMsg('🗑️ 草稿已清除', 'info');
  }

  // ========================= 带重试的恢复 =========================

  async function tryRestoreWithRetry() {
    if (hasRestoredOnce) return;
    clearTimeout(retryTimer);

    const ok = await restoreDraft();
    if (ok) { retryCount = 0; return; }

    retryCount++;
    if (retryCount < CONFIG.RESTORE_MAX_RETRIES) {
      retryTimer = setTimeout(tryRestoreWithRetry, CONFIG.RESTORE_RETRY_INTERVAL);
    }
  }

  // ========================= 图片/Picker 恢复提示 UI =========================

  function showPickerAndImageHint(hintFields, savedAt) {
    if (imageHintEl) imageHintEl.remove();

    imageHintEl = document.createElement('div');
    imageHintEl.id = 'form-draft-hint';

    const d = new Date(savedAt);
    const timeStr = pad(d.getMonth() + 1) + '-' + pad(d.getDate()) +
      ' ' + pad(d.getHours()) + ':' + pad(d.getMinutes());

    let html = `
      <div class="fdh-header">
        <span class="fdh-title">⚠️ 以下内容自动恢复失败，需手动重选</span>
        <span class="fdh-sub">（草稿 ${timeStr}）</span>
        <button class="fdh-close" title="关闭">✕</button>
      </div>
      <div class="fdh-list">
    `;

    hintFields.forEach(({ field, savedVal }) => {
      const title = field.formItem
        ? (getFieldTitle(field.formItem) || field.key).slice(0, 40)
        : field.key.slice(0, 40);

      const isSubField = field.type && field.type.startsWith('sub-');
      const prefix = isSubField ? '📋 ' : '';

      if ((field.type === 'image-upload' || field.type === 'sub-image-upload') && savedVal && savedVal.files) {
        html += `<div class="fdh-item">
          <div class="fdh-item-title">📷 ${prefix}${escHtml(title)}</div>
          <div class="fdh-img-list">`;
        savedVal.files.forEach(f => {
          html += `<a href="${escHtml(f.url)}" target="_blank" class="fdh-img-link">
            <img src="${escHtml(f.url)}" alt="${escHtml(f.name)}" class="fdh-img-thumb" onerror="this.style.display='none'"/>
            <span>${escHtml(f.name || '图片')}</span>
          </a>`;
        });
        html += `</div></div>`;
      } else if ((field.type === 'multi-select' || field.type === 'sub-multi-select') && savedVal && savedVal.tags) {
        html += `<div class="fdh-item">
          <div class="fdh-item-title">👥 ${prefix}${escHtml(title)}</div>
          <div class="fdh-tags">`;
        savedVal.tags.forEach(t => {
          html += `<span class="fdh-tag">${escHtml(t)}</span>`;
        });
        html += `</div></div>`;
      } else if ((field.type === 'single-select' || field.type === 'sub-single-select') && savedVal) {
        const label = savedVal.label || String(savedVal);
        html += `<div class="fdh-item">
          <div class="fdh-item-title">🔗 ${prefix}${escHtml(title)}</div>
          <div class="fdh-tags"><span class="fdh-tag">${escHtml(label)}</span></div>
        </div>`;
      }
    });

    html += `</div>`;
    imageHintEl.innerHTML = html;

    imageHintEl.querySelector('.fdh-close').addEventListener('click', () => {
      imageHintEl.remove();
      imageHintEl = null;
    });

    document.body.appendChild(imageHintEl);
  }

  function escHtml(str) {
    return String(str || '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  // ========================= 草稿指示器 UI =========================

  function createIndicator() {
    if (indicatorEl) return;
    indicatorEl = document.createElement('div');
    indicatorEl.id = 'form-draft-indicator';
    indicatorEl.innerHTML = `
      <div class="fdi-icon">💾</div>
      <div class="fdi-text">
        <span class="fdi-label">草稿已保存</span>
        <span class="fdi-time"></span>
      </div>
      <button class="fdi-clear" title="清除草稿">✕</button>
    `;
    indicatorEl.querySelector('.fdi-clear').addEventListener('click', e => {
      e.stopPropagation();
      clearDraft();
    });
    document.body.appendChild(indicatorEl);
  }

  function updateIndicator(savedAt, fieldCount) {
    if (!indicatorEl) createIndicator();
    const d = new Date(savedAt);
    const timeEl = indicatorEl.querySelector('.fdi-time');
    if (timeEl) {
      timeEl.textContent = pad(d.getHours()) + ':' + pad(d.getMinutes()) +
        ' · ' + (fieldCount || '') + '个字段';
    }
    indicatorEl.classList.add('fdi-visible');
  }

  function showToastMsg(message, type) {
    if (toastEl) { toastEl.remove(); toastEl = null; }
    toastEl = document.createElement('div');
    toastEl.id = 'form-draft-toast';
    toastEl.className = 'fdt-' + (type || 'info');
    toastEl.textContent = message;
    document.body.appendChild(toastEl);
    requestAnimationFrame(() => toastEl && toastEl.classList.add('fdt-show'));
    setTimeout(() => {
      if (!toastEl) return;
      toastEl.classList.remove('fdt-show');
      setTimeout(() => { if (toastEl) { toastEl.remove(); toastEl = null; } }, 400);
    }, CONFIG.TOAST_DURATION);
  }

  // ========================= 事件监听 =========================

  function attachListeners() {
    document.addEventListener('input', handleInputEvent, true);
    document.addEventListener('change', handleInputEvent, true);
    document.addEventListener('click', handleClickEvent, true);
    document.addEventListener('blur', handleBlurEvent, true);
    document.addEventListener('keydown', handleKeydownEvent, true);

    // 页面卸载前同步保存（localStorage 备份，因为 chrome.storage 是异步的）
    window.addEventListener('beforeunload', () => {
      if (!hasUnsavedChanges) return;
      const k = getDraftKey();
      const d = collectFormData();
      if (Object.keys(d).length > 0) {
        const entry = {
          url: location.href, title: document.title,
          data: d, savedAt: Date.now(), fieldCount: Object.keys(d).length
        };
        try {
          localStorage.setItem('_formDraftBackup', JSON.stringify({ key: k, entry }));
        } catch (e) { /* ignore */ }
        try { chrome.storage.local.set({ [k]: entry }); } catch (e) { /* ignore */ }
      }
    });

    // 页面隐藏时保存（切换标签页等）
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'hidden' && hasUnsavedChanges) {
        saveDraft(false);
      }
    });

    // 来自 popup 的消息
    chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
      if (msg.action === 'saveDraft') {
        saveDraft(true).then(() => sendResponse({ success: true }));
        return true;
      }
      if (msg.action === 'clearDraft') {
        clearDraft().then(() => sendResponse({ success: true }));
        return true;
      }
      if (msg.action === 'getDraftInfo') {
        const k = getDraftKey();
        chrome.storage.local.get(k).then(r => sendResponse({ draft: r[k] || null }));
        return true;
      }
      if (msg.action === 'restoreDraft') {
        hasRestoredOnce = false;
        retryCount = 0;
        tryRestoreWithRetry().then(() => sendResponse({ success: true }));
        return true;
      }
    });
  }

  function handleInputEvent(e) {
    if (isRestoring) return;
    const el = e.target;
    if (!el) return;
    const tag = el.tagName && el.tagName.toLowerCase();
    if (['input', 'textarea', 'select'].includes(tag) && !el.disabled && !el.readOnly) {
      debounceSave();
    }
  }

  function handleBlurEvent(e) {
    if (isRestoring) return;
    const el = e.target;
    if (!el) return;
    const tag = el.tagName && el.tagName.toLowerCase();
    if (tag === 'input' || tag === 'textarea') {
      setTimeout(debounceSave, 200);
    }
  }

  function handleClickEvent(e) {
    if (isRestoring) return;
    const el = e.target;
    if (!el) return;

    // radio / checkbox
    if (el.tagName === 'INPUT' && (el.type === 'radio' || el.type === 'checkbox')) {
      setTimeout(debounceSave, 100);
      return;
    }

    // label 包含 radio
    const radioLabel = el.closest &&
      el.closest('label.mtd-prime-radio, .mtd-prime-radio-group-item, [class*="radio-item"]');
    if (radioLabel) {
      setTimeout(debounceSave, 200);
      return;
    }

    // 子表单"新增行"按钮
    const addRowBtn = el.closest &&
      el.closest('button[class*="add"], button[class*="Add"], .jm-sub-form-add, .jm-table-add, [class*="add-row"], [class*="addRow"]');
    if (addRowBtn) {
      setTimeout(debounceSave, 800);
      return;
    }

    // 子表单"删除行"按钮
    const delRowBtn = el.closest &&
      el.closest('button[class*="delete"], button[class*="remove"], .jm-sub-form-delete, .jm-table-delete, [class*="delete-row"], [class*="remove-row"]');
    if (delRowBtn) {
      setTimeout(debounceSave, 800);
      return;
    }

    // picker 选项点击后保存
    const pickerOpt = el.closest &&
      el.closest('[class*="option"]:not([class*="disabled"]), [class*="select-option"]');
    if (pickerOpt) {
      setTimeout(debounceSave, 500);
      return;
    }

    // picker 标签删除
    const closeBtn = el.closest &&
      el.closest('.mtd-prime-select-multiple-item [class*="close"], .mtd-prime-select-multiple-item .mtd-prime-icon');
    if (closeBtn) {
      setTimeout(debounceSave, 300);
      return;
    }

    // 图片上传完成后的 close 按钮（删除图片）
    const imgDeleteBtn = el.closest &&
      el.closest('.JMUpload [class*="delete"], .form-ui-upload [class*="remove"], [class*="jm-upload"] [class*="delete"]');
    if (imgDeleteBtn) {
      setTimeout(debounceSave, 500);
      return;
    }

    // 图片上传区域点击（触发文件选择）
    const uploadArea = el.closest &&
      el.closest('.JMUpload, .form-ui-upload, [class*="jm-upload"], [class*="jmUpload"]');
    if (uploadArea) {
      // 上传后有延迟，需要稍长等待
      setTimeout(debounceSave, 2000);
      return;
    }
  }

  function handleKeydownEvent(e) {
    if (isRestoring) return;
    if (e.key === 'Enter' || e.key === 'Tab') {
      const el = e.target;
      if (el && (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA')) {
        setTimeout(debounceSave, 300);
      }
    }
  }

  // ========================= MutationObserver（SPA 动态渲染） =========================

  function startObserver() {
    if (observer) observer.disconnect();

    let domChangeTimer = null;
    let uploadSaveTimer = null;
    observer = new MutationObserver(mutations => {
      let relevant = false;
      let uploadChanged = false;

      for (const m of mutations) {
        // 图片上传完成检测：上传容器内新增了 img 节点
        if (!isRestoring && m.target) {
          const uploadContainer = m.target.closest &&
            m.target.closest('.JMUpload, .form-ui-upload, [class*="jm-upload"], [class*="jmUpload"]');
          if (uploadContainer) {
            uploadChanged = true;
          }
        }

        if (!hasRestoredOnce) {
          for (const node of m.addedNodes) {
            if (node.nodeType !== 1) continue;
            if (
              (node.matches && node.matches(
                '.jm-form-item, .mtd-prime-radio-group, input, textarea, form, .jm-sub-form-row, .jm-sub-form, .jm-table'
              )) ||
              (node.querySelector && node.querySelector(
                '.jm-form-item, .mtd-prime-radio-group, input, textarea, .jm-sub-form-row'
              ))
            ) {
              relevant = true;
              break;
            }
          }
        }
        if (relevant && uploadChanged) break;
      }

      if (uploadChanged) {
        // 图片上传变化，延迟保存
        clearTimeout(uploadSaveTimer);
        uploadSaveTimer = setTimeout(() => {
          if (!isRestoring) debounceSave();
        }, 1500);
      }

      if (relevant) {
        clearTimeout(domChangeTimer);
        domChangeTimer = setTimeout(tryRestoreWithRetry, CONFIG.DOM_CHANGE_DELAY);
      }
    });

    observer.observe(document.documentElement, { childList: true, subtree: true });
  }

  // ========================= 自动保存 =========================

  function startAutoSave() {
    clearInterval(autoSaveTimer);
    autoSaveTimer = setInterval(() => {
      if (hasUnsavedChanges) saveDraft(false);
    }, CONFIG.AUTO_SAVE_INTERVAL);
  }

  // ========================= localStorage 备份恢复 =========================

  async function restoreFromLocalStorageBackup() {
    try {
      const backup = localStorage.getItem('_formDraftBackup');
      if (!backup) return;
      const { key, entry } = JSON.parse(backup);
      if (key && entry && entry.data) {
        await chrome.storage.local.set({ [key]: entry });
        localStorage.removeItem('_formDraftBackup');
        console.log('[FormDraft] 已从 localStorage 备份恢复草稿');
      }
    } catch (e) { /* ignore */ }
  }

  // ========================= 初始化 =========================

  async function init() {
    if (document.readyState !== 'complete') {
      await new Promise(r => window.addEventListener('load', r, { once: true }));
    }

    await restoreFromLocalStorageBackup();

    attachListeners();
    startAutoSave();
    startObserver();

    setTimeout(tryRestoreWithRetry, CONFIG.RESTORE_INITIAL_DELAY);
  }

  init();

})();