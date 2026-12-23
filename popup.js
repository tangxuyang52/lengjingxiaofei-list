/* ============================================================
 * 冷静清单 - popup.js
 * 纯前端实现，所有数据只保存在 chrome.storage.local
 * 不发起任何网络请求，不追踪，不插入联盟链接
 *
 * 状态说明：
 *   存储里只有三种 status：cooling / bought / discarded
 *   “可决定”是渲染时动态判断：status === 'cooling' && Date.now() >= unlockAt
 * ============================================================ */

// ===== 常量 =====
const STORAGE_KEY = 'items';             // 记录列表存储键
const PREFS_KEY = 'prefs';               // 用户偏好存储键
const DEFAULT_DAYS = 7;                  // 默认冷却天数
const DAY_MS = 24 * 60 * 60 * 1000;      // 一天的毫秒数
const HOUR_MS = 60 * 60 * 1000;          // 一小时的毫秒数
const MAX_DAYS = 365;                    // 冷却天数上限
const MAX_IMPORT_SIZE = 2 * 1024 * 1024; // 导入文件大小上限 2MB
const MAX_IMPORT_COUNT = 5000;           // 单次导入条数上限
const MAX_RENDER = 300;                  // 单次渲染上限，超过只显示前 N 条
const UNDO_TIMEOUT = 3000;               // 删除撤销提示保留时长
const EXTEND_DAYS = 3;                   // “再冷静几天”默认天数
const DUP_CONFIRM_TIMEOUT = 5000;        // 重复 URL 二次确认有效期

// ===== 运行时状态 =====
let items = [];                          // 全部记录
let activeFilter = 'all';                // 当前筛选：all / cooling / ready / done
let searchQuery = '';                    // 搜索关键词
let sortMode = 'default';                // 排序方式
let selectedDays = DEFAULT_DAYS;         // 当前选中的冷却天数
let customMode = false;                  // 是否使用自定义天数
let currentTab = { title: '', url: '' }; // 当前标签页信息
let clearConfirmTimer = null;            // 清空按钮二次确认的定时器
let undoToastTimer = null;               // 删除撤销提示的定时器
let searchDebounceTimer = null;          // 搜索防抖定时器
let refreshTimer = null;                 // 到期自动刷新的定时器
let lastDeleted = null;                  // 最近一次删除的记录 { item, index }
let undoAction = null;                   // 当前撤销条点击时要执行的回调
let pendingDupUrl = null;                // 重复 URL 二次确认的暂存
let pendingDupTimer = null;              // 二次确认自动恢复的定时器
let lastAddedId = null;                  // 刚加入的记录 id，用于高亮
let lastAddedTimer = null;               // 高亮结束的定时器
let showAllDone = false;                 // 已处理是否展开全部

// DOM 引用缓存
const el = {};

/* ============================================================
 * 启动
 * ============================================================ */
if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', init);
} else {
  init();
}

async function init() {
  cacheDom();
  bindEvents();
  await loadItems();
  const prefs = await loadPrefs();
  applyPrefs(prefs);
  render();
  await fillCurrentTab();
  // 打开 popup 后自动聚焦价格框（名称通常已预填）
  if (el.priceInput && !el.formCard.classList.contains('collapsed')) {
    el.priceInput.focus();
  }
}

function cacheDom() {
  el.savedAmount = document.getElementById('savedAmount');
  el.savedCount = document.getElementById('savedCount');
  el.formCard = document.getElementById('formCard');
  el.formBody = document.getElementById('formBody');
  el.toggleFormBtn = document.getElementById('toggleFormBtn');
  el.nameInput = document.getElementById('nameInput');
  el.priceInput = document.getElementById('priceInput');
  el.reReadPriceBtn = document.getElementById('reReadPriceBtn');
  el.noteInput = document.getElementById('noteInput');
  el.customDaysInput = document.getElementById('customDaysInput');
  el.cooldownSeg = document.getElementById('cooldownSeg');
  el.addBtn = document.getElementById('addBtn');
  el.sourceHint = document.getElementById('sourceHint');
  el.tabs = document.getElementById('tabs');
  el.searchInput = document.getElementById('searchInput');
  el.sortSelect = document.getElementById('sortSelect');
  el.list = document.getElementById('list');
  el.emptyTip = document.getElementById('emptyTip');
  el.clearDoneBtn = document.getElementById('clearDoneBtn');
  el.exportBtn = document.getElementById('exportBtn');
  el.importBtn = document.getElementById('importBtn');
  el.importFile = document.getElementById('importFile');
  el.undoToast = document.getElementById('undoToast');
  el.undoText = document.getElementById('undoText');
  el.undoBtn = document.getElementById('undoBtn');
}

function bindEvents() {
  // 表单折叠
  el.toggleFormBtn.addEventListener('click', () => {
    const collapsed = el.formCard.classList.toggle('collapsed');
    el.toggleFormBtn.textContent = collapsed ? '展开' : '收起';
    el.toggleFormBtn.setAttribute('aria-expanded', String(!collapsed));
  });

  // 加入清单
  el.addBtn.addEventListener('click', handleAdd);

  // 名称 / 价格 / 备注输入框按回车都可加入
  [el.nameInput, el.priceInput, el.noteInput].forEach((input) => {
    input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        handleAdd();
      }
    });
  });

  // 价格输入即时校验
  el.priceInput.addEventListener('input', validatePrice);

  // 重读页面价格
  el.reReadPriceBtn.addEventListener('click', handleReReadPrice);

  // 冷却天数选择
  el.cooldownSeg.addEventListener('click', (e) => {
    const btn = e.target.closest('.seg-btn');
    if (!btn) return;

    const days = btn.dataset.days;
    el.cooldownSeg.querySelectorAll('.seg-btn').forEach((b) => b.classList.remove('active'));
    btn.classList.add('active');

    if (days === 'custom') {
      customMode = true;
      el.customDaysInput.hidden = false;
      el.customDaysInput.focus();
    } else {
      customMode = false;
      el.customDaysInput.hidden = true;
      selectedDays = Number(days);
    }
    savePrefs();
  });

  // 自定义天数即时校验
  el.customDaysInput.addEventListener('input', validateCustomDays);

  // 筛选标签
  el.tabs.addEventListener('click', (e) => {
    const tab = e.target.closest('.tab');
    if (!tab) return;

    el.tabs.querySelectorAll('.tab').forEach((t) => t.classList.remove('active'));
    tab.classList.add('active');
    activeFilter = tab.dataset.filter;
    showAllDone = false; // 切换筛选时重置折叠
    renderList();
  });

  // 搜索（防抖 200ms）
  el.searchInput.addEventListener('input', () => {
    if (searchDebounceTimer) clearTimeout(searchDebounceTimer);
    searchDebounceTimer = setTimeout(() => {
      searchQuery = el.searchInput.value;
      showAllDone = false;
      renderList();
    }, 200);
  });

  // 排序
  el.sortSelect.addEventListener('change', () => {
    sortMode = el.sortSelect.value;
    renderList();
  });

  // 清空已处理（两次点击确认，避免弹窗关闭 popup）
  el.clearDoneBtn.addEventListener('click', handleClearDone);

  // 导出
  el.exportBtn.addEventListener('click', handleExport);

  // 导入
  el.importBtn.addEventListener('click', () => el.importFile.click());
  el.importFile.addEventListener('change', handleImportFile);

  // 撤销条按钮
  el.undoBtn.addEventListener('click', () => {
    if (typeof undoAction === 'function') {
      const fn = undoAction;
      undoAction = null;
      fn();
    }
  });

  // 页面重新可见时刷新一次
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) {
      render();
    }
  });
}

/* ============================================================
 * 读取当前标签页：标题 / URL / 价格
 * 价格读取失败时静默降级，交由用户手动输入
 * ============================================================ */
async function fillCurrentTab() {
  const tab = await getCurrentTab();
  if (!tab) {
    setHint('未能读取当前标签页，请手动填写。');
    return;
  }

  currentTab = {
    title: typeof tab.title === 'string' ? tab.title : '',
    url: typeof tab.url === 'string' ? tab.url : ''
  };

  // 用页面标题预填商品名称（用户可自行修改）
  if (currentTab.title && !el.nameInput.value) {
    el.nameInput.value = currentTab.title.slice(0, 120);
  }

  // 尝试读取页面可见文本中的价格
  const price = await tryReadPriceFromTab(tab);
  if (price !== null) {
    el.priceInput.value = formatMoney(price);
    setHint('已尝试读取页面价格，请确认后加入清单。');
  } else {
    el.priceInput.value = '';
    setHint('未读取到价格，请手动填写。');
  }
}

/** 重读按钮：重新尝试读取当前标签页价格 */
async function handleReReadPrice() {
  const tab = await getCurrentTab();
  if (!tab) {
    setHint('未能读取当前标签页。');
    return;
  }

  currentTab = {
    title: typeof tab.title === 'string' ? tab.title : currentTab.title,
    url: typeof tab.url === 'string' ? tab.url : currentTab.url
  };

  const price = await tryReadPriceFromTab(tab);
  if (price !== null) {
    el.priceInput.value = formatMoney(price);
    setHint('已重新读取价格，请确认。');
    validatePrice();
  } else {
    setHint('仍未读取到价格，请手动填写。');
  }
}

async function getCurrentTab() {
  try {
    const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
    return tabs && tabs[0] ? tabs[0] : null;
  } catch (e) {
    return null;
  }
}

/**
 * 尝试从当前标签页读取价格。
 * 只做两件事：注入一段只读脚本，读取页面结构化价格标记或可见文本。
 * 任何失败都返回 null，绝不发起网络请求。
 */
async function tryReadPriceFromTab(tab) {
  if (!tab || !tab.id) return null;

  const url = tab.url || '';
  // 只处理普通网页，chrome:// 等特殊页面直接跳过
  if (!/^https?:\/\//i.test(url)) return null;

  try {
    const results = await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      func: extractPriceFromPage
    });
    const value = results && results[0] ? results[0].result : null;
    if (typeof value === 'number' && isFinite(value) && value > 0) {
      return value;
    }
  } catch (e) {
    // 没有权限 / 页面不允许注入 / 执行失败，一律降级为手动输入
  }
  return null;
}

/**
 * 这个函数会被序列化后注入到目标页面执行。
 * 注意：函数体内不能引用 popup 里的任何外部变量！
 * 它只读取页面结构 / 可见文本，不修改页面，不发起任何请求。
 *
 * 读取优先级：
 *   1. meta 标签（product:price:amount / og:price:amount 等）
 *   2. [itemprop="price"] 的 content 或文本
 *   3. [data-price] 属性
 *   4. JSON-LD 里的 offers.price
 *   5. 全文正则兜底（¥199 / 199 元）
 */
function extractPriceFromPage() {
  const MAX_TEXT_LEN = 20000;

  function toNumber(raw) {
    if (raw === null || raw === undefined) return null;
    const str = String(raw).replace(/[^\d.,]/g, '').replace(/,/g, '');
    if (!str) return null;
    const n = parseFloat(str);
    if (!isFinite(n) || n <= 0 || n > 10000000) return null;
    return n;
  }

  function cleanText(s) {
    return String(s || '').replace(/\s+/g, ' ').trim();
  }

  // ---- 1. meta 标签 ----
  const metaProps = [
    'product:price:amount',
    'og:price:amount',
    'twitter:data1',
    'price'
  ];
  for (const p of metaProps) {
    let meta = null;
    try {
      meta = document.querySelector(
        'meta[property="' + p + '"], meta[name="' + p + '"]'
      );
    } catch (e) {
      meta = null;
    }
    if (meta) {
      const n = toNumber(meta.getAttribute('content'));
      if (n !== null) return n;
    }
  }

  // ---- 2. itemprop="price" ----
  try {
    const priceEl = document.querySelector('[itemprop="price"]');
    if (priceEl) {
      const n = toNumber(priceEl.getAttribute('content') || priceEl.textContent);
      if (n !== null) return n;
    }
  } catch (e) {
    // 忽略
  }

  // ---- 3. data-price 属性 ----
  try {
    const dataEl = document.querySelector('[data-price]');
    if (dataEl) {
      const n = toNumber(dataEl.getAttribute('data-price'));
      if (n !== null) return n;
    }
  } catch (e) {
    // 忽略
  }

  // ---- 4. JSON-LD ----
  try {
    const scripts = document.querySelectorAll('script[type="application/ld+json"]');
    for (const s of scripts) {
      let data = null;
      try {
        data = JSON.parse(s.textContent || '');
      } catch (e) {
        continue;
      }
      const arr = Array.isArray(data) ? data : [data];
      for (const obj of arr) {
        const offers = obj && obj.offers;
        if (!offers) continue;
        const offerArr = Array.isArray(offers) ? offers : [offers];
        for (const o of offerArr) {
          const n = toNumber(o && (o.price || o.lowPrice));
          if (n !== null) return n;
        }
      }
    }
  } catch (e) {
    // 忽略
  }

  // ---- 5. 全文正则兜底 ----
  let text = '';
  try {
    text = document.body ? document.body.innerText : '';
  } catch (e) {
    text = '';
  }
  if (!text) {
    try {
      text = document.documentElement ? document.documentElement.textContent : '';
    } catch (e) {
      text = '';
    }
  }
  text = cleanText(text).slice(0, MAX_TEXT_LEN);
  if (!text) return null;

  const candidates = [];

  // ¥199 / ￥199.00 / RMB 199 / CNY 199
  const reCurrency = /(?:¥|￥|RMB|CNY)\s*([0-9][0-9,]*(?:\.[0-9]{1,2})?)/g;
  let m;
  while ((m = reCurrency.exec(text)) !== null) {
    const n = toNumber(m[1]);
    if (n !== null) candidates.push({ index: m.index, value: n });
    if (candidates.length > 50) break;
  }

  // 199 元
  const reYuan = /([0-9][0-9,]*(?:\.[0-9]{1,2})?)\s*元/g;
  while ((m = reYuan.exec(text)) !== null) {
    const n = toNumber(m[1]);
    if (n !== null) candidates.push({ index: m.index, value: n });
    if (candidates.length > 50) break;
  }

  if (candidates.length === 0) return null;

  // 取页面上最先出现的一个价格（通常是主价格）
  candidates.sort((a, b) => a.index - b.index);
  return candidates[0].value;
}

/* ============================================================
 * 本地存储：记录 + 偏好
 * ============================================================ */
function loadItems() {
  return new Promise((resolve) => {
    chrome.storage.local.get([STORAGE_KEY], (result) => {
      const raw = result && result[STORAGE_KEY];
      const list = Array.isArray(raw) ? raw : [];
      items = list.map(normalizeItem).filter(Boolean);
      resolve();
    });
  });
}

function saveItems() {
  return new Promise((resolve) => {
    chrome.storage.local.set({ [STORAGE_KEY]: items }, () => {
      if (chrome.runtime && chrome.runtime.lastError) {
        setHint('保存失败：本地存储空间不足，请先导出并清理旧记录。');
      }
      resolve();
    });
  });
}

function loadPrefs() {
  return new Promise((resolve) => {
    chrome.storage.local.get([PREFS_KEY], (res) => {
      resolve(res && res[PREFS_KEY] ? res[PREFS_KEY] : null);
    });
  });
}

function savePrefs() {
  const prefs = {
    lastDays: selectedDays,
    customMode: customMode,
    customDays: customMode ? el.customDaysInput.value : ''
  };
  chrome.storage.local.set({ [PREFS_KEY]: prefs });
}

function applyPrefs(prefs) {
  if (!prefs) return;

  if (prefs.customMode && prefs.customDays) {
    customMode = true;
    selectedDays = Number(prefs.lastDays) || DEFAULT_DAYS;
    el.customDaysInput.value = String(prefs.customDays);
    el.customDaysInput.hidden = false;
    el.cooldownSeg.querySelectorAll('.seg-btn').forEach((b) => {
      b.classList.toggle('active', b.dataset.days === 'custom');
    });
  } else {
    const days = Number(prefs.lastDays);
    if ([3, 7, 14].indexOf(days) !== -1) {
      selectedDays = days;
      customMode = false;
      el.cooldownSeg.querySelectorAll('.seg-btn').forEach((b) => {
        b.classList.toggle('active', Number(b.dataset.days) === days);
      });
    }
  }
}

/** 把任意来源的数据整理成合法记录，非法记录返回 null */
function normalizeItem(raw) {
  if (!raw || typeof raw !== 'object') return null;

  const price = Number(raw.price);
  if (!Number.isFinite(price) || price < 0) return null;

  const createdRaw = Number(raw.createdAt);
  const createdAt = Number.isFinite(createdRaw) && createdRaw > 0 ? createdRaw : Date.now();

  let cooldownDays = Number(raw.cooldownDays);
  if (!Number.isFinite(cooldownDays) || cooldownDays < 1) cooldownDays = DEFAULT_DAYS;
  cooldownDays = Math.min(MAX_DAYS, Math.round(cooldownDays));

  const unlockRaw = Number(raw.unlockAt);
  const unlockAt = Number.isFinite(unlockRaw) && unlockRaw > 0
    ? unlockRaw
    : createdAt + cooldownDays * DAY_MS;

  let status = String(raw.status || 'cooling');
  if (status === 'ready') status = 'cooling';
  if (['cooling', 'bought', 'discarded'].indexOf(status) === -1) {
    status = 'cooling';
  }

  const url = typeof raw.url === 'string' && /^https?:\/\//i.test(raw.url) ? raw.url : '';

  const updatedRaw = Number(raw.updatedAt);
  const decidedRaw = Number(raw.decidedAt);

  return {
    id: typeof raw.id === 'string' && raw.id ? raw.id : generateId(),
    name: String(raw.name || '').slice(0, 200) || '未命名商品',
    price: Math.round(price * 100) / 100,
    note: String(raw.note || '').slice(0, 500),
    url: url,
    createdAt: createdAt,
    cooldownDays: cooldownDays,
    unlockAt: unlockAt,
    status: status,
    updatedAt: Number.isFinite(updatedRaw) ? updatedRaw : createdAt,
    decidedAt: Number.isFinite(decidedRaw) ? decidedRaw : undefined
  };
}

function generateId() {
  return 'it_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 8);
}

/* ============================================================
 * 动态判断：是否已到“可决定”
 * ============================================================ */
function isReady(item) {
  return item.status === 'cooling' && Date.now() >= item.unlockAt;
}

/* ============================================================
 * 加入冷静清单
 * ============================================================ */
async function handleAdd() {
  const name = el.nameInput.value.trim();
  const priceRaw = el.priceInput.value.trim();
  const note = el.noteInput.value.trim();

  // 价格校验
  if (priceRaw === '') {
    setHint('请先填写价格，再加入清单。');
    el.priceInput.focus();
    return;
  }
  const price = Number(priceRaw);
  if (!Number.isFinite(price) || price <= 0) {
    setHint('价格需要是大于 0 的数字。');
    el.priceInput.focus();
    return;
  }
  if (price > 10000000) {
    setHint('价格看起来太大了，请检查一下。');
    el.priceInput.focus();
    return;
  }

  // 冷却天数校验
  const days = getSelectedDays();
  if (!Number.isFinite(days) || days < 1 || days > MAX_DAYS || Math.floor(days) !== days) {
    setHint('冷却天数需要是 1 到 365 之间的整数。');
    if (customMode) el.customDaysInput.focus();
    return;
  }

  // 重复 URL 检测（只对 http/https 页面生效）
  const pageUrl = /^https?:\/\//i.test(currentTab.url) ? currentTab.url : '';
  if (pageUrl) {
    const dup = items.find((it) => it.status === 'cooling' && it.url === pageUrl);
    if (dup && pendingDupUrl !== pageUrl) {
      pendingDupUrl = pageUrl;
      el.addBtn.textContent = '仍然加入';
      setHint('这个页面已在冷却中，再点一次确认添加。');
      if (pendingDupTimer) clearTimeout(pendingDupTimer);
      pendingDupTimer = setTimeout(() => {
        pendingDupUrl = null;
        el.addBtn.textContent = '加入冷静清单';
      }, DUP_CONFIRM_TIMEOUT);
      return;
    }
  }

  // 清理重复确认状态
  pendingDupUrl = null;
  if (pendingDupTimer) {
    clearTimeout(pendingDupTimer);
    pendingDupTimer = null;
  }
  el.addBtn.textContent = '加入冷静清单';

  const now = Date.now();
  const item = {
    id: generateId(),
    name: name || currentTab.title.slice(0, 120) || '未命名商品',
    price: Math.round(price * 100) / 100,
    note: note,
    url: pageUrl,
    createdAt: now,
    cooldownDays: days,
    unlockAt: now + days * DAY_MS,
    status: 'cooling',
    updatedAt: now
  };

  items.unshift(item);
  lastAddedId = item.id;

  await saveItems();
  render();

  // 高亮新记录 1.5 秒，之后重新渲染移除高亮
  if (lastAddedTimer) clearTimeout(lastAddedTimer);
  lastAddedTimer = setTimeout(() => {
    lastAddedId = null;
    renderList();
  }, 1500);

  // 清空价格和备注，名称保留
  el.priceInput.value = '';
  el.noteInput.value = '';
  el.priceInput.closest('.price-wrap').classList.remove('invalid');
  setHint('已加入冷静清单，' + days + ' 天后可以决定。');
}

function getSelectedDays() {
  if (customMode) {
    const raw = el.customDaysInput.value.trim();
    if (raw === '') return NaN;
    return Number(raw);
  }
  return selectedDays;
}

/* ============================================================
 * 即时校验
 * ============================================================ */
function validatePrice() {
  const raw = el.priceInput.value.trim();
  const wrap = el.priceInput.closest('.price-wrap');
  if (raw === '') {
    wrap.classList.remove('invalid');
    return;
  }
  const n = Number(raw);
  const ok = Number.isFinite(n) && n > 0 && n <= 10000000;
  wrap.classList.toggle('invalid', !ok);
}

function validateCustomDays() {
  if (!customMode) return;
  const raw = el.customDaysInput.value.trim();
  if (raw === '') {
    el.customDaysInput.classList.remove('invalid');
    return;
  }
  const n = Number(raw);
  const ok = Number.isFinite(n) && n >= 1 && n <= MAX_DAYS && Math.floor(n) === n;
  el.customDaysInput.classList.toggle('invalid', !ok);
}

/* ============================================================
 * 渲染
 * ============================================================ */
function render() {
  renderSaved();
  renderList();
  updateBadge();
  scheduleRefresh();
}

/** 渲染“已省下”总额 = 所有 discarded 记录的 price 之和 */
function renderSaved() {
  const discarded = items.filter((it) => it.status === 'discarded');
  const total = discarded.reduce((sum, it) => sum + (Number(it.price) || 0), 0);
  el.savedAmount.textContent = '¥' + formatMoney(total);
  el.savedCount.textContent = discarded.length > 0
    ? '（放弃 ' + discarded.length + ' 件）'
    : '';
}

/** 图标角标：显示当前“可决定”的数量 */
function updateBadge() {
  if (!chrome.action || !chrome.action.setBadgeText) return;
  const count = items.filter((it) => isReady(it)).length;
  try {
    chrome.action.setBadgeText({ text: count > 0 ? String(count) : '' });
    if (count > 0) {
      chrome.action.setBadgeBackgroundColor({ color: '#eda13a' });
    }
  } catch (e) {
    // 忽略：某些环境不支持角标
  }
}

/**
 * 到期自动刷新：找到最近的 unlockAt，设一个精准定时器
 * 只设一个定时器，到点 render 后重新计算下一个，不轮询
 */
function scheduleRefresh() {
  if (refreshTimer) {
    clearTimeout(refreshTimer);
    refreshTimer = null;
  }

  let nearest = null;
  items.forEach((it) => {
    if (it.status === 'cooling' && it.unlockAt > Date.now()) {
      if (nearest === null || it.unlockAt < nearest) nearest = it.unlockAt;
    }
  });
  if (nearest === null) return;

  // 最多等 24 小时，避免 setTimeout 超长溢出
  const delay = Math.min(nearest - Date.now() + 100, DAY_MS);
  refreshTimer = setTimeout(() => {
    render();
  }, delay);
}

function renderList() {
  el.list.innerHTML = '';

  const q = searchQuery.trim().toLowerCase();

  // 1. 筛选 + 搜索
  let filtered = items.filter((it) => {
    if (!matchesFilter(it)) return false;
    if (q && !matchesSearch(it, q)) return false;
    return true;
  });

  // 2. 排序
  sortList(filtered);

  // 3. 已处理默认折叠（只在“已处理”筛选下生效）
  let truncatedDone = false;
  let doneTotal = 0;
  if (activeFilter === 'done' && !showAllDone) {
    doneTotal = filtered.length;
    if (filtered.length > 3) {
      filtered = filtered.slice(0, 3);
      truncatedDone = true;
    }
  }

  // 4. 长列表保护
  let truncatedLong = false;
  if (filtered.length > MAX_RENDER) {
    filtered = filtered.slice(0, MAX_RENDER);
    truncatedLong = true;
  }

  // 5. 空状态
  if (filtered.length === 0) {
    el.emptyTip.textContent = getEmptyText();
    el.emptyTip.style.display = 'block';
  } else {
    el.emptyTip.style.display = 'none';
  }

  // 6. 渲染每条记录
  filtered.forEach((it) => el.list.appendChild(renderItem(it)));

  // 7. 折叠时的“展开全部”
  if (truncatedDone) {
    const moreLi = document.createElement('li');
    moreLi.className = 'more-item';
    const moreBtn = document.createElement('button');
    moreBtn.type = 'button';
    moreBtn.className = 'btn small';
    moreBtn.textContent = '展开全部 ' + doneTotal + ' 条';
    moreBtn.addEventListener('click', () => {
      showAllDone = true;
      renderList();
    });
    moreLi.appendChild(moreBtn);
    el.list.appendChild(moreLi);
  }

  // 8. 长列表截断提示
  if (truncatedLong) {
    const tipLi = document.createElement('li');
    tipLi.className = 'more-item';
    tipLi.textContent = '仅显示前 ' + MAX_RENDER + ' 条，请用搜索缩小范围。';
    el.list.appendChild(tipLi);
  }
}

function matchesFilter(item) {
  if (activeFilter === 'all') return true;
  if (activeFilter === 'cooling') return item.status === 'cooling' && !isReady(item);
  if (activeFilter === 'ready') return item.status === 'cooling' && isReady(item);
  if (activeFilter === 'done') return item.status === 'bought' || item.status === 'discarded';
  return true;
}

function matchesSearch(item, q) {
  return (item.name || '').toLowerCase().indexOf(q) !== -1 ||
         (item.note || '').toLowerCase().indexOf(q) !== -1;
}

function sortList(list) {
  const rank = (item) => {
    if (item.status === 'bought' || item.status === 'discarded') return 2;
    return isReady(item) ? 0 : 1;
  };

  if (sortMode === 'price-desc') {
    list.sort((a, b) => b.price - a.price || rank(a) - rank(b));
    return;
  }
  if (sortMode === 'created-desc') {
    list.sort((a, b) => b.createdAt - a.createdAt);
    return;
  }

  // 默认：可决定 → 冷却中（快到期的在前）→ 已处理（最新处理的在前）
  list.sort((a, b) => {
    const ra = rank(a);
    const rb = rank(b);
    if (ra !== rb) return ra - rb;
    if (a.status === 'cooling') return a.unlockAt - b.unlockAt;
    return (b.decidedAt || b.updatedAt || b.createdAt) -
           (a.decidedAt || a.updatedAt || a.createdAt);
  });
}

function getEmptyText() {
  const q = searchQuery.trim();
  if (q) return '没有匹配“' + q + '”的记录。';
  switch (activeFilter) {
    case 'cooling': return '没有正在冷却的商品。';
    case 'ready': return '暂时没有到期的商品，再等等。';
    case 'done': return '还没有处理过任何商品。';
    default: return '还没有记录，先把想买的东西存进来吧。';
  }
}

/** 剩余时间显示：不足 24 小时精确到小时 */
function formatRemaining(unlockAt) {
  const diff = unlockAt - Date.now();
  if (diff <= 0) return '已到期，可以决定了';
  if (diff < DAY_MS) {
    const hours = Math.max(1, Math.ceil(diff / HOUR_MS));
    return '还剩 ' + hours + ' 小时';
  }
  const days = Math.ceil(diff / DAY_MS);
  return '还剩 ' + days + ' 天';
}

/** 用 DOM API 构建单条记录，避免 innerHTML 带来的注入风险 */
function renderItem(item) {
  const readyNow = isReady(item);
  const isDone = item.status === 'bought' || item.status === 'discarded';

  const li = document.createElement('li');
  li.className = 'item ' +
    (readyNow ? 'status-ready' : 'status-' + item.status) +
    (isDone ? ' compact' : '') +
    (item.id === lastAddedId ? ' item-new' : '');

  // --- 标题行：名称 + 价格 ---
  const head = document.createElement('div');
  head.className = 'item-head';

  const nameEl = document.createElement('div');
  nameEl.className = 'item-name';
  nameEl.textContent = item.name || '（未命名商品）';
  nameEl.title = item.name || '';

  const priceEl = document.createElement('div');
  priceEl.className = 'item-price';
  priceEl.textContent = '¥' + formatMoney(item.price);

  head.appendChild(nameEl);
  head.appendChild(priceEl);
  li.appendChild(head);

  // --- 备注 ---
  if (item.note) {
    const noteEl = document.createElement('div');
    noteEl.className = 'item-note';
    noteEl.textContent = item.note;
    li.appendChild(noteEl);
  }

  // --- 元信息 ---
  const metaEl = document.createElement('div');
  metaEl.className = 'item-meta';

  if (item.status === 'cooling') {
    metaEl.textContent = '加入 ' + formatDate(item.createdAt) +
      ' · 到期 ' + formatDate(item.unlockAt) + ' · ' + formatRemaining(item.unlockAt);
  } else {
    const decidedText = item.status === 'bought' ? '已购买' : '已放弃';
    const decidedTime = item.decidedAt ? ' · 决定时间 ' + formatDate(item.decidedAt) : '';
    metaEl.textContent = '加入 ' + formatDate(item.createdAt) + ' · ' + decidedText + decidedTime;
  }
  li.appendChild(metaEl);

  // --- 进度条（仅 cooling 状态显示）---
  if (item.status === 'cooling') {
    const bar = document.createElement('div');
    bar.className = 'progress';
    bar.setAttribute('role', 'progressbar');
    bar.setAttribute('aria-valuemin', '0');
    bar.setAttribute('aria-valuemax', '100');

    const fill = document.createElement('div');
    fill.className = 'progress-fill';

    const totalSpan = Math.max(1, item.unlockAt - item.createdAt);
    const elapsed = Math.min(totalSpan, Math.max(0, Date.now() - item.createdAt));
    const pct = Math.round((elapsed / totalSpan) * 100);
    fill.style.width = pct + '%';
    bar.setAttribute('aria-valuenow', String(pct));

    if (readyNow) fill.classList.add('done');

    bar.appendChild(fill);
    li.appendChild(bar);
  }

  // --- 操作区 ---
  const actions = document.createElement('div');
  actions.className = 'item-actions';

  if (item.status === 'cooling' && !readyNow) {
    const badge = document.createElement('span');
    badge.className = 'badge cooling';
    badge.textContent = '冷却中';
    actions.appendChild(badge);
  } else if (item.status === 'cooling' && readyNow) {
    const badge = document.createElement('span');
    badge.className = 'badge ready';
    badge.textContent = '可以决定了';
    actions.appendChild(badge);

    const buyBtn = document.createElement('button');
    buyBtn.type = 'button';
    buyBtn.className = 'btn tiny';
    buyBtn.textContent = '买了';
    buyBtn.setAttribute('aria-label', '标记为已购买');
    buyBtn.addEventListener('click', () => decide(item.id, 'bought'));

    const dropBtn = document.createElement('button');
    dropBtn.type = 'button';
    dropBtn.className = 'btn tiny primary';
    dropBtn.textContent = '不要了';
    dropBtn.setAttribute('aria-label', '标记为不要了，并计入已省下');
    dropBtn.addEventListener('click', () => decide(item.id, 'discarded'));

    const extendBtn = document.createElement('button');
    extendBtn.type = 'button';
    extendBtn.className = 'btn tiny';
    extendBtn.textContent = '再等 ' + EXTEND_DAYS + ' 天';
    extendBtn.setAttribute('aria-label', '再冷静 ' + EXTEND_DAYS + ' 天');
    extendBtn.addEventListener('click', () => extendCooldown(item.id, EXTEND_DAYS));

    actions.appendChild(buyBtn);
    actions.appendChild(dropBtn);
    actions.appendChild(extendBtn);
  } else {
    const badge = document.createElement('span');
    badge.className = 'badge ' + item.status;
    badge.textContent = item.status === 'bought' ? '已购买' : '已放弃';
    actions.appendChild(badge);

    const undoBtn = document.createElement('button');
    undoBtn.type = 'button';
    undoBtn.className = 'btn tiny';
    undoBtn.textContent = '撤销决定';
    undoBtn.setAttribute('aria-label', '撤销决定，回到冷却中');
    undoBtn.addEventListener('click', () => undoDecision(item.id));
    actions.appendChild(undoBtn);
  }

  // 打开原页面（仅 http/https）
  if (item.url && /^https?:\/\//i.test(item.url)) {
    const link = document.createElement('a');
    link.className = 'link';
    link.href = item.url;
    link.target = '_blank';
    link.rel = 'noopener noreferrer';
    link.textContent = '打开页面';
    actions.appendChild(link);
  }

  // 删除
  const delBtn = document.createElement('button');
  delBtn.type = 'button';
  delBtn.className = 'btn tiny danger';
  delBtn.textContent = '删除';
  delBtn.setAttribute('aria-label', '删除这条记录');
  delBtn.addEventListener('click', () => removeItem(item.id));
  actions.appendChild(delBtn);

  li.appendChild(actions);
  return li;
}

/* ============================================================
 * 操作：决定 / 再冷静 / 撤销决定 / 删除 / 清空
 * ============================================================ */
function decide(id, status) {
  const item = items.find((it) => it.id === id);
  if (!item) return;

  const now = Date.now();
  item.status = status;
  item.decidedAt = now;
  item.updatedAt = now;

  saveItems().then(() => {
    render();
    if (status === 'discarded') {
      setHint('已放弃，¥' + formatMoney(item.price) + ' 已计入“已省下”。');
    } else {
      setHint('已标记为“买了”。');
    }
  });
}

/** 再冷静几天：把 unlockAt 往后推，status 保持 cooling */
function extendCooldown(id, days) {
  const item = items.find((it) => it.id === id);
  if (!item) return;

  item.unlockAt = Date.now() + days * DAY_MS;
  item.updatedAt = Date.now();

  saveItems().then(() => {
    render();
    setHint('已再冷静 ' + days + ' 天。');
  });
}

/** 撤销已处理决定：把 bought / discarded 改回 cooling */
function undoDecision(id) {
  const item = items.find((it) => it.id === id);
  if (!item) return;
  if (item.status !== 'bought' && item.status !== 'discarded') return;

  item.status = 'cooling';
  delete item.decidedAt;
  item.updatedAt = Date.now();

  saveItems().then(() => {
    render();
    setHint('已撤销决定，回到冷却中。');
  });
}

/** 删除单条记录，3 秒内可点“撤销”恢复 */
function removeItem(id) {
  const index = items.findIndex((it) => it.id === id);
  if (index === -1) return;

  const [removed] = items.splice(index, 1);
  lastDeleted = { item: removed, index: index };

  saveItems().then(() => {
    render();
    showUndoToast(
      '已删除“' + (removed.name || '未命名商品') + '”',
      () => restoreDeleted()
    );
  });
}

function restoreDeleted() {
  if (!lastDeleted) return;
  const { item, index } = lastDeleted;
  lastDeleted = null;
  hideUndoToast();

  if (items.some((it) => it.id === item.id)) return;

  const pos = Math.min(index, items.length);
  items.splice(pos, 0, item);

  saveItems().then(() => {
    render();
    setHint('已恢复被删除的记录。');
  });
}

function showUndoToast(text, onUndo) {
  el.undoText.textContent = text;
  el.undoToast.hidden = false;
  undoAction = onUndo;

  if (undoToastTimer) clearTimeout(undoToastTimer);
  undoToastTimer = setTimeout(() => {
    lastDeleted = null;
    undoAction = null;
    hideUndoToast();
  }, UNDO_TIMEOUT);
}

function hideUndoToast() {
  el.undoToast.hidden = true;
  if (undoToastTimer) {
    clearTimeout(undoToastTimer);
    undoToastTimer = null;
  }
}

/** 清空已处理：两次点击确认（避免弹窗关闭 popup） */
function handleClearDone() {
  const doneCount = items.filter((it) => it.status === 'bought' || it.status === 'discarded').length;

  if (doneCount === 0) {
    setHint('没有已处理的记录可清空。');
    return;
  }

  if (el.clearDoneBtn.dataset.confirm === '1') {
    el.clearDoneBtn.dataset.confirm = '0';
    el.clearDoneBtn.textContent = '清空已处理';
    if (clearConfirmTimer) {
      clearTimeout(clearConfirmTimer);
      clearConfirmTimer = null;
    }

    items = items.filter((it) => it.status !== 'bought' && it.status !== 'discarded');
    saveItems().then(() => {
      render();
      setHint('已清空 ' + doneCount + ' 条已处理记录。');
    });
    return;
  }

  el.clearDoneBtn.dataset.confirm = '1';
  el.clearDoneBtn.textContent = '确认清空 ' + doneCount + ' 条？';

  if (clearConfirmTimer) clearTimeout(clearConfirmTimer);
  clearConfirmTimer = setTimeout(() => {
    el.clearDoneBtn.dataset.confirm = '0';
    el.clearDoneBtn.textContent = '清空已处理';
    clearConfirmTimer = null;
  }, 3000);
}

/* ============================================================
 * 导出 / 导入 JSON（纯本地文件，不经过网络）
 * ============================================================ */
function handleExport() {
  try {
    const payload = {
      app: '冷静清单',
      version: 2,
      note: '冷静清单导出文件，可在扩展内导入。',
      exportedAt: new Date().toISOString(),
      items: items
    };

    const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);

    const a = document.createElement('a');
    a.href = url;
    a.download = 'lengjing-list-' + formatDateTimeForFile(new Date()) + '.json';

    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);

    setTimeout(() => URL.revokeObjectURL(url), 3000);

    setHint('已导出 ' + items.length + ' 条记录。');
  } catch (e) {
    setHint('导出失败，请重试。');
  }
}

function handleImportFile(event) {
  const file = event.target.files && event.target.files[0];
  event.target.value = '';
  if (!file) return;

  if (file.size > MAX_IMPORT_SIZE) {
    setHint('导入失败：文件超过 2MB，请拆分后再导入。');
    return;
  }

  const reader = new FileReader();

  reader.onerror = () => {
    setHint('读取文件失败，请重试。');
  };

  reader.onload = () => {
    try {
      const text = String(reader.result || '');
      const data = JSON.parse(text);

      const rawList = Array.isArray(data)
        ? data
        : (data && Array.isArray(data.items) ? data.items : null);

      if (!rawList) {
        setHint('导入失败：文件格式不正确。');
        return;
      }

      if (rawList.length > MAX_IMPORT_COUNT) {
        setHint('导入失败：单次最多导入 ' + MAX_IMPORT_COUNT + ' 条记录。');
        return;
      }

      const existingIds = new Set(items.map((it) => it.id));
      let added = 0;
      let skipped = 0;

      rawList.forEach((raw) => {
        const item = normalizeItem(raw);
        if (!item) {
          skipped++;
          return;
        }
        if (existingIds.has(item.id)) {
          skipped++;
          return;
        }
        existingIds.add(item.id);
        items.push(item);
        added++;
      });

      saveItems().then(() => {
        render();
        setHint('导入完成（合并模式）：新增 ' + added + ' 条，跳过 ' + skipped + ' 条。');
      });
    } catch (e) {
      setHint('导入失败：不是有效的 JSON 文件。');
    }
  };

  reader.readAsText(file);
}

/* ============================================================
 * 工具函数
 * ============================================================ */
function setHint(text) {
  el.sourceHint.textContent = text || '';
}

/** 金额格式化：整数不带小数，非整数保留两位 */
function formatMoney(n) {
  const num = Number(n) || 0;
  if (Number.isInteger(num)) return String(num);
  return num.toFixed(2);
}

/** 时间戳 → YYYY-MM-DD */
function formatDate(ts) {
  const d = new Date(ts);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return y + '-' + m + '-' + day;
}

/** 时间戳 → YYYYMMDD-HHMM（用于导出文件名） */
function formatDateTimeForFile(d) {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  const h = String(d.getHours()).padStart(2, '0');
  const min = String(d.getMinutes()).padStart(2, '0');
  return '' + y + m + day + '-' + h + min;
}
