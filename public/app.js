(() => {
  'use strict';

  const VIEWS = ['overview', 'tasks', 'runs'];
  const VIEW_STORAGE_KEY = 'chrono:view';
  const THEME_STORAGE_KEY = 'chrono:theme';
  const PAGE_META = {
    overview: {
      eyebrow: 'OVERVIEW',
      title: '概览',
      subtitle: '调度状态与即将发生的执行',
    },
    tasks: {
      eyebrow: 'TASKS',
      title: '任务',
      subtitle: '创建、调度并掌控每一个自动化任务',
    },
    runs: {
      eyebrow: 'ACTIVITY',
      title: '执行记录',
      subtitle: '查看每次运行的输出、耗时与结果',
    },
  };

  const TASK_STATUS_META = {
    running: { label: '运行中', tone: 'info' },
    active: { label: '已启用', tone: 'success' },
    paused: { label: '已暂停', tone: 'muted' },
    completed: { label: '已完成', tone: 'completed' },
    missed: { label: '已错过', tone: 'warning' },
  };

  const RUN_STATUS_META = {
    running: { label: '运行中', tone: 'info', icon: 'loader', spin: true },
    success: { label: '成功', tone: 'success', icon: 'check-circle' },
    failed: { label: '失败', tone: 'danger', icon: 'x-circle' },
    timeout: { label: '超时', tone: 'warning', icon: 'timer' },
    error: { label: '错误', tone: 'danger', icon: 'alert-triangle' },
    missed: { label: '已错过', tone: 'warning', icon: 'clock' },
  };

  const RUN_FILTER_STATUSES = {
    all: null,
    running: ['running'],
    success: ['success'],
    failed: ['failed', 'timeout', 'error'],
    missed: ['missed'],
  };

  const FORM_FIELD_IDS = {
    name: 'task-name',
    description: 'task-description',
    command: 'task-command',
    cwd: 'task-cwd',
    timeoutSec: 'task-timeout',
    cronExpression: 'cron-input',
    runAt: 'run-at',
    enabled: 'task-enabled',
  };

  const state = {
    view: 'overview',
    tasks: [],
    runs: [],
    config: {
      timezone: Intl.DateTimeFormat().resolvedOptions().timeZone || 'Asia/Shanghai',
      schedulerRunning: true,
    },
    loaded: false,
    loadError: null,
    connectionLost: false,
    taskFilter: 'all',
    taskQuery: '',
    runFilter: 'all',
    runQuery: '',
    editingTaskId: null,
    formMode: 'cron',
    submittingForm: false,
    submittingDelete: false,
    openTaskId: null,
    openRunId: null,
    liveRun: null,
    pendingDeleteId: null,
    previewCache: new Map(),
    previewTimer: null,
    previewSeq: 0,
    refreshTimer: null,
    refreshInFlight: null,
    refreshQueued: false,
    bootstrapInFlight: false,
    sse: null,
  };

  const els = {};

  class ApiError extends Error {
    constructor(message, { status = 0, field = null } = {}) {
      super(message);
      this.name = 'ApiError';
      this.status = status;
      this.field = field;
    }
  }

  const $ = (selector, root = document) => root.querySelector(selector);
  const $$ = (selector, root = document) => [...root.querySelectorAll(selector)];

  function icon(name, extraClass = '') {
    const className = extraClass ? `icon ${extraClass}` : 'icon';
    return `<svg class="${className}" aria-hidden="true"><use href="#i-${name}"></use></svg>`;
  }

  function escapeHtml(value) {
    const map = {
      '&': '&amp;',
      '<': '&lt;',
      '>': '&gt;',
      '"': '&quot;',
      "'": '&#39;',
    };
    return String(value ?? '').replace(/[&<>"']/g, (char) => map[char]);
  }

  function pad2(value) {
    return String(value).padStart(2, '0');
  }

  function toDate(value) {
    if (value instanceof Date) {
      return Number.isNaN(value.getTime()) ? null : value;
    }
    if (typeof value === 'string' || typeof value === 'number') {
      const date = new Date(value);
      return Number.isNaN(date.getTime()) ? null : date;
    }
    return null;
  }

  function getTimezone() {
    return state.config.timezone || 'Asia/Shanghai';
  }

  function getTheme() {
    return document.documentElement.getAttribute('data-theme') === 'light' ? 'light' : 'dark';
  }

  function applyTheme(theme, { persist = false } = {}) {
    const next = theme === 'light' ? 'light' : 'dark';
    document.documentElement.setAttribute('data-theme', next);
    if (persist) {
      try {
        window.localStorage.setItem(THEME_STORAGE_KEY, next);
      } catch {
        // Storage can be unavailable in private mode; the theme still applies.
      }
    }

    const meta = document.getElementById('meta-theme-color');
    if (meta) meta.setAttribute('content', next === 'light' ? '#edf3f6' : '#070b10');

    if (els.themeToggle) {
      const label = next === 'light' ? '切换到夜间模式' : '切换到日间模式';
      els.themeToggle.setAttribute('aria-label', label);
      els.themeToggle.title = label;
    }
    if (els.themeToggleLabel) {
      els.themeToggleLabel.textContent = next === 'light' ? '夜间' : '日间';
    }
  }

  function toggleTheme() {
    applyTheme(getTheme() === 'light' ? 'dark' : 'light', { persist: true });
  }

  function watchSystemTheme() {
    if (typeof window.matchMedia !== 'function') return;
    const media = window.matchMedia('(prefers-color-scheme: light)');
    const handleChange = (event) => {
      let stored = null;
      try {
        stored = window.localStorage.getItem(THEME_STORAGE_KEY);
      } catch {
        // Keep following the current browser preference.
      }
      if (!stored) applyTheme(event.matches ? 'light' : 'dark');
    };
    if (typeof media.addEventListener === 'function') {
      media.addEventListener('change', handleChange);
    } else if (typeof media.addListener === 'function') {
      media.addListener(handleChange);
    }
  }

  const formatterCache = new Map();

  function numericDateFormatter(timeZone) {
    const key = `numeric:${timeZone}`;
    if (!formatterCache.has(key)) {
      formatterCache.set(
        key,
        new Intl.DateTimeFormat('en-CA', {
          timeZone,
          year: 'numeric',
          month: '2-digit',
          day: '2-digit',
          hour: '2-digit',
          minute: '2-digit',
          second: '2-digit',
          hourCycle: 'h23',
        }),
      );
    }
    return formatterCache.get(key);
  }

  function weekdayFormatter(timeZone) {
    const key = `weekday:${timeZone}`;
    if (!formatterCache.has(key)) {
      formatterCache.set(
        key,
        new Intl.DateTimeFormat('zh-CN', {
          timeZone,
          weekday: 'short',
        }),
      );
    }
    return formatterCache.get(key);
  }

  function getDateParts(value) {
    const date = toDate(value);
    if (!date) throw new RangeError('无效的日期');
    const parts = {};
    for (const part of numericDateFormatter(getTimezone()).formatToParts(date)) {
      if (part.type !== 'literal') parts[part.type] = part.value;
    }
    return {
      year: Number(parts.year),
      month: Number(parts.month),
      day: Number(parts.day),
      hour: Number(parts.hour),
      minute: Number(parts.minute),
      second: Number(parts.second),
    };
  }

  function getWeekdayShort(value) {
    const date = toDate(value);
    if (!date) return '';
    return weekdayFormatter(getTimezone()).format(date);
  }

  function getTimeZoneOffset(date, timeZone = getTimezone()) {
    const parts = {};
    for (const part of numericDateFormatter(timeZone).formatToParts(date)) {
      if (part.type !== 'literal') parts[part.type] = part.value;
    }
    const asUtc = Date.UTC(
      Number(parts.year),
      Number(parts.month) - 1,
      Number(parts.day),
      Number(parts.hour),
      Number(parts.minute),
      Number(parts.second),
    );
    const epoch = Math.floor(date.getTime() / 1000) * 1000;
    return asUtc - epoch;
  }

  function localInputToIso(value) {
    const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})/.exec(String(value || ''));
    if (!match) return null;
    const [, year, month, day, hour, minute] = match.map(Number);
    if (!year || !month || !day || Number.isNaN(hour) || Number.isNaN(minute)) return null;
    const targetUtc = Date.UTC(year, month - 1, day, hour, minute, 0);
    let guess = new Date(targetUtc);
    let offset = getTimeZoneOffset(guess);
    guess = new Date(targetUtc - offset);
    offset = getTimeZoneOffset(guess);
    return new Date(targetUtc - offset).toISOString();
  }

  function isoToLocalInput(value) {
    const date = toDate(value);
    if (!date) return '';
    const parts = getDateParts(date);
    return `${parts.year}-${pad2(parts.month)}-${pad2(parts.day)}T${pad2(parts.hour)}:${pad2(parts.minute)}`;
  }

  function dayDelta(value, reference = new Date()) {
    const first = toDate(value);
    const second = toDate(reference);
    if (!first || !second) return 0;
    const a = getDateParts(first);
    const b = getDateParts(second);
    const firstUtc = Date.UTC(a.year, a.month - 1, a.day);
    const secondUtc = Date.UTC(b.year, b.month - 1, b.day);
    return Math.round((firstUtc - secondUtc) / 86400000);
  }

  function formatAbsolute(value, style = 'short', reference = new Date()) {
    const date = toDate(value);
    if (!date) return '—';
    const parts = getDateParts(date);
    const time = `${pad2(parts.hour)}:${pad2(parts.minute)}`;
    const fullTime = `${time}:${pad2(parts.second)}`;
    const datePrefix = `${parts.year}年${parts.month}月${parts.day}日`;
    const referenceDate = toDate(reference) || new Date();

    if (style === 'time') return time;
    if (style === 'clockTime') return fullTime;
    if (style === 'clockDate') return `${parts.month}月${parts.day}日 · ${getWeekdayShort(date)}`;
    if (style === 'long') return `${datePrefix} ${time}`;
    if (style === 'full') return `${datePrefix} ${fullTime}`;

    const delta = dayDelta(value, referenceDate);
    if (style === 'short') {
      if (delta === 0) return `今天 ${time}`;
      if (delta === 1) return `明天 ${time}`;
      if (delta === -1) return `昨天 ${time}`;
      if (parts.year === getDateParts(referenceDate).year) {
        return `${parts.month}月${parts.day}日 ${time}`;
      }
    }
    return `${datePrefix} ${time}`;
  }

  function formatDayLabel(value, reference = new Date()) {
    const date = toDate(value);
    if (!date) return '—';
    const delta = dayDelta(value, reference);
    if (delta === 0) return '今天';
    if (delta === 1) return '明天';
    if (delta === -1) return '昨天';
    const parts = getDateParts(date);
    return `${parts.month}月${parts.day}日`;
  }

  function formatCountdown(value, reference = new Date()) {
    const date = toDate(value);
    if (!date) return '—';
    const diff = date.getTime() - reference.getTime();
    if (diff <= 0) return '即将执行';
    if (diff < 60000) return `${Math.max(1, Math.ceil(diff / 1000))} 秒`;
    if (diff < 3600000) {
      const minutes = Math.floor(diff / 60000);
      const seconds = Math.floor((diff % 60000) / 1000);
      return `${minutes} 分 ${seconds} 秒`;
    }
    if (diff < 86400000) {
      const hours = Math.floor(diff / 3600000);
      const minutes = Math.floor((diff % 3600000) / 60000);
      return minutes > 0 ? `${hours} 小时 ${minutes} 分` : `${hours} 小时`;
    }
    const days = Math.floor(diff / 86400000);
    const hours = Math.floor((diff % 86400000) / 3600000);
    return hours > 0 ? `${days} 天 ${hours} 小时` : `${days} 天`;
  }

  function formatRelativePast(value, reference = new Date()) {
    const date = toDate(value);
    if (!date) return '—';
    const diff = reference.getTime() - date.getTime();
    if (diff < 0) return formatCountdown(date, reference);
    if (diff < 45000) return '刚刚';
    if (diff < 3600000) return `${Math.max(1, Math.floor(diff / 60000))} 分钟前`;
    const delta = dayDelta(value, reference);
    if (delta === 0) return `${Math.floor(diff / 3600000)} 小时前`;
    if (delta === 1) return `昨天 ${formatAbsolute(date, 'time', reference)}`;
    if (delta < 7) return `${delta} 天前`;
    return formatAbsolute(date, 'short', reference);
  }

  function formatDuration(milliseconds) {
    if (!Number.isFinite(milliseconds) || milliseconds < 0) return '—';
    if (milliseconds < 1000) return `${Math.round(milliseconds)} ms`;
    const totalSeconds = Math.round(milliseconds / 1000);
    const hours = Math.floor(totalSeconds / 3600);
    const minutes = Math.floor((totalSeconds % 3600) / 60);
    const seconds = totalSeconds % 60;
    if (hours > 0) return `${hours} 小时 ${minutes} 分`;
    if (minutes > 0) return `${minutes} 分 ${seconds} 秒`;
    return `${seconds} 秒`;
  }

  function formatLiveDuration(startedAt, reference = new Date()) {
    const started = toDate(startedAt);
    if (!started) return '—';
    return formatDuration(Math.max(0, reference.getTime() - started.getTime()));
  }

  function startOfDayInZone(reference = new Date()) {
    const parts = getDateParts(reference);
    return new Date(localInputToIso(`${parts.year}-${pad2(parts.month)}-${pad2(parts.day)}T00:00`));
  }

  function endOfDayInZone(reference = new Date()) {
    const parts = getDateParts(reference);
    const next = new Date(Date.UTC(parts.year, parts.month - 1, parts.day + 1));
    const key = `${next.getUTCFullYear()}-${pad2(next.getUTCMonth() + 1)}-${pad2(next.getUTCDate())}`;
    return new Date(localInputToIso(`${key}T00:00`));
  }

  function triggerLabel(trigger) {
    return trigger === 'scheduled' ? '定时触发' : '手动执行';
  }

  function resolveRunMeta(status) {
    return (
      RUN_STATUS_META[status] || {
        label: status || '未知',
        tone: 'muted',
        icon: 'info',
      }
    );
  }

  function resolveTaskMeta(status) {
    return TASK_STATUS_META[status] || TASK_STATUS_META.paused;
  }

  function findTask(id) {
    return state.tasks.find((task) => task.id === id) || null;
  }

  function findRun(id) {
    return state.runs.find((run) => run.id === id) || null;
  }

  function findRunForDisplay(runId) {
    const stored = findRun(runId);
    if (stored) return stored;

    const task = state.tasks.find((item) => item.activeRun?.runId === runId);
    if (!task || !task.activeRun) return null;
    return {
      id: runId,
      taskId: task.id,
      taskName: task.name,
      trigger: task.activeRun.trigger,
      scheduledFor: task.activeRun.scheduledFor,
      status: 'running',
      startedAt: task.activeRun.startedAt,
      finishedAt: null,
      durationMs: Math.max(0, Date.now() - Date.parse(task.activeRun.startedAt)),
      exitCode: null,
      signal: null,
      stdout: '',
      stderr: '',
      active: true,
    };
  }

  function isFinishedOnce(task) {
    return task.scheduleType === 'once' && !task.enabled && (task.completedAt || task.missedAt);
  }

  function canToggleTask(task) {
    return !isFinishedOnce(task);
  }

  // Modal helpers

  function syncBodyScrollLock() {
    document.documentElement.classList.toggle('has-dialog', $$('dialog[open]').length > 0);
  }

  function openModal(dialog) {
    if (!dialog) return;
    if (!dialog.open) dialog.showModal();
    syncBodyScrollLock();
  }

  function closeModal(dialog) {
    if (!dialog) return;
    if (dialog.open) dialog.close();
    syncBodyScrollLock();
  }

  function closeDialogSafely(dialog) {
    if (!dialog) return;
    if (dialog.id === 'task-dialog' && state.submittingForm) return;
    if (dialog.id === 'confirm-dialog' && state.submittingDelete) return;
    closeModal(dialog);
  }

  // API and notifications

  async function api(path, { method = 'GET', body, headers = {} } = {}) {
    const finalHeaders = {
      Accept: 'application/json',
      ...headers,
    };
    const init = {
      method,
      headers: finalHeaders,
    };
    if (body !== undefined) {
      finalHeaders['Content-Type'] = 'application/json';
      init.body = JSON.stringify(body);
    }

    let response;
    try {
      response = await fetch(path, init);
    } catch {
      throw new ApiError('无法连接本地服务，请确认「时序」仍在运行。');
    }

    const contentType = response.headers.get('content-type') || '';
    let payload = null;
    if (response.status !== 204 && contentType.includes('application/json')) {
      try {
        payload = await response.json();
      } catch {
        payload = null;
      }
    }

    if (!response.ok) {
      const message =
        payload && typeof payload.error === 'string'
          ? payload.error
          : `请求失败（HTTP ${response.status}）`;
      throw new ApiError(message, {
        status: response.status,
        field: payload && typeof payload.field === 'string' ? payload.field : null,
      });
    }

    return payload;
  }

  function showToast(message, type = 'info') {
    const iconName = type === 'success' ? 'check-circle' : type === 'error' ? 'alert-triangle' : 'info';
    const element = document.createElement('div');
    element.className = `toast is-${type}`;
    element.setAttribute('role', type === 'error' ? 'alert' : 'status');
    element.innerHTML = `${icon(iconName)}<span></span>`;
    element.querySelector('span').textContent = String(message);
    els.toastRoot.append(element);

    while (els.toastRoot.children.length > 4) {
      els.toastRoot.firstElementChild?.remove();
    }

    const lifetime = type === 'error' ? 4300 : 3100;
    setTimeout(() => {
      element.classList.add('is-leaving');
      setTimeout(() => element.remove(), 200);
    }, lifetime);
  }

  function setBootError(message) {
    if (!els.bootError) return;
    if (!message) {
      els.bootError.hidden = true;
      els.bootErrorText.textContent = '';
      return;
    }
    els.bootError.hidden = false;
    els.bootErrorText.textContent = message;
  }

  async function copyToClipboard(text) {
    try {
      if (navigator.clipboard && window.isSecureContext) {
        await navigator.clipboard.writeText(text);
        return true;
      }
    } catch {
      // Fall through to the selection-based fallback.
    }

    const helper = document.createElement('textarea');
    helper.value = text;
    helper.setAttribute('readonly', '');
    helper.style.position = 'fixed';
    helper.style.opacity = '0';
    document.body.append(helper);
    helper.select();
    let copied = false;
    try {
      copied = document.execCommand('copy');
    } catch {
      copied = false;
    }
    helper.remove();
    return copied;
  }

  // Rendering helpers

  function loadingBlock(extraClass = '') {
    const className = extraClass ? `skeleton loading-block ${extraClass}` : 'skeleton loading-block';
    return `<div class="${className}" aria-hidden="true"></div>`;
  }

  function loadingMarkup() {
    return `
      <div class="loading-layout" aria-label="正在加载">
        <div class="loading-stats">
          <div class="skeleton"></div>
          <div class="skeleton"></div>
          <div class="skeleton"></div>
          <div class="skeleton"></div>
        </div>
        <div class="loading-panels">
          <div class="skeleton"></div>
          <div class="skeleton"></div>
        </div>
      </div>
    `;
  }

  function taskStatusPill(task) {
    const meta = resolveTaskMeta(task.effectiveStatus);
    const runningClass = task.effectiveStatus === 'running' ? ' is-running' : '';
    return `<span class="status-pill${runningClass} tone-${meta.tone}"><i></i>${meta.label}</span>`;
  }

  function retryButton() {
    return `<button type="button" class="btn btn-primary" data-action="retry">${icon('history')}重新加载</button>`;
  }

  function renderLoading() {
    els.overviewContent.innerHTML = loadingMarkup();
    els.taskList.innerHTML = loadingBlock();
    els.runList.innerHTML = loadingBlock();
    for (const table of $$('.task-table, .run-table')) {
      table.classList.add('is-loading');
      table.classList.remove('is-empty');
    }
  }

  function renderUnavailable(message) {
    const markup = `
      <div class="empty-block">
        <div class="empty-block-icon">${icon('alert-triangle')}</div>
        <h3>暂时无法加载数据</h3>
        <p>${escapeHtml(message || '请确认本地服务仍在运行，然后重试。')}</p>
        ${retryButton()}
      </div>
    `;
    els.overviewContent.innerHTML = markup;
    els.taskList.innerHTML = markup;
    els.runList.innerHTML = markup;
    for (const table of $$('.task-table, .run-table')) {
      table.classList.remove('is-loading');
      table.classList.add('is-empty');
    }
  }

  function setTaskFilter(filter) {
    if (!['all', 'active', 'paused', 'completed'].includes(filter)) return;
    state.taskFilter = filter;
    renderTaskControls();
    renderTaskList();
  }

  function setRunFilter(filter) {
    if (!['all', 'success', 'failed', 'missed'].includes(filter)) return;
    state.runFilter = filter;
    renderRunControls();
    renderRunList();
  }

  function resetTaskFilters() {
    state.taskFilter = 'all';
    state.taskQuery = '';
    els.taskSearch.value = '';
    renderTaskControls();
    renderTaskList();
  }

  function resetRunFilters() {
    state.runFilter = 'all';
    state.runQuery = '';
    els.runSearch.value = '';
    renderRunControls();
    renderRunList();
  }

  function taskCounts() {
    const counts = { all: 0, active: 0, paused: 0, completed: 0 };
    for (const task of state.tasks) {
      counts.all += 1;
      if (task.effectiveStatus === 'active' || task.effectiveStatus === 'running') {
        counts.active += 1;
      } else if (task.effectiveStatus === 'completed') {
        counts.completed += 1;
      } else {
        counts.paused += 1;
      }
    }
    return counts;
  }

  function runCounts() {
    const counts = { all: state.runs.length, running: 0, success: 0, failed: 0, missed: 0 };
    for (const run of state.runs) {
      if (run.status === 'running') counts.running += 1;
      else if (run.status === 'success') counts.success += 1;
      else if (run.status === 'missed') counts.missed += 1;
      else counts.failed += 1;
    }
    return counts;
  }

  function renderTaskControls() {
    const counts = taskCounts();
    for (const button of $$('#task-filters [data-filter]')) {
      const filter = button.dataset.filter;
      const active = filter === state.taskFilter;
      button.classList.toggle('is-active', active);
      button.setAttribute('aria-pressed', String(active));
      const badge = button.querySelector('[data-filter-count]');
      if (badge && filter in counts) badge.textContent = String(counts[filter]);
    }
  }

  function renderRunControls() {
    const counts = runCounts();
    for (const button of $$('#run-filters [data-filter]')) {
      const filter = button.dataset.filter;
      const active = filter === state.runFilter;
      button.classList.toggle('is-active', active);
      button.setAttribute('aria-pressed', String(active));
      const badge = button.querySelector('[data-filter-count]');
      if (badge && filter in counts) badge.textContent = String(counts[filter]);
    }
  }

  function taskSortValue(value) {
    const time = Date.parse(value);
    return Number.isFinite(time) ? time : Number.MAX_SAFE_INTEGER;
  }

  function getVisibleTasks() {
    const query = state.taskQuery.trim().toLowerCase();
    const visible = state.tasks.filter((task) => {
      if (state.taskFilter === 'active') {
        if (task.effectiveStatus !== 'active' && task.effectiveStatus !== 'running') return false;
      } else if (state.taskFilter === 'paused') {
        if (task.effectiveStatus !== 'paused' && task.effectiveStatus !== 'missed') return false;
      } else if (state.taskFilter === 'completed') {
        if (task.effectiveStatus !== 'completed') return false;
      }

      if (!query) return true;
      return [
        task.name,
        task.description,
        task.command,
        task.cronExpression || '',
        task.scheduleLabel || '',
      ]
        .join('\n')
        .toLowerCase()
        .includes(query);
    });

    const rank = { running: 0, active: 1, paused: 2, missed: 3, completed: 4 };
    return visible.sort((a, b) => {
      const rankDelta = (rank[a.effectiveStatus] ?? 9) - (rank[b.effectiveStatus] ?? 9);
      if (rankDelta !== 0) return rankDelta;
      if (a.effectiveStatus === 'active' || a.effectiveStatus === 'running') {
        return taskSortValue(a.nextRunAt) - taskSortValue(b.nextRunAt);
      }
      return (Date.parse(b.updatedAt) || 0) - (Date.parse(a.updatedAt) || 0);
    });
  }

  function getVisibleRuns() {
    const query = state.runQuery.trim().toLowerCase();
    const statuses = RUN_FILTER_STATUSES[state.runFilter] || null;
    return state.runs.filter((run) => {
      if (statuses && !statuses.includes(run.status)) return false;
      if (!query) return true;
      return String(run.taskName || '').toLowerCase().includes(query);
    });
  }

  function getUpcomingTasks() {
    return state.tasks
      .filter((task) => task.enabled && task.nextRunAt)
      .sort((a, b) => taskSortValue(a.nextRunAt) - taskSortValue(b.nextRunAt));
  }

  function computeOverviewStats() {
    const now = new Date();
    const dayStart = startOfDayInZone(now).getTime();
    const dayEnd = endOfDayInZone(now).getTime();
    const todayRuns = state.runs.filter((run) => {
      if (run.status === 'missed') return false;
      const started = Date.parse(run.startedAt);
      return Number.isFinite(started) && started >= dayStart && started < dayEnd;
    });
    const todayRunning = todayRuns.filter((run) => run.status === 'running').length;
    const todayFinished = todayRuns.filter((run) => run.status !== 'running');
    const successCount = todayFinished.filter((run) => run.status === 'success').length;
    const failedCount = todayFinished.length - successCount;
    const successRate = todayFinished.length
      ? Math.round((successCount / todayFinished.length) * 100)
      : null;
    const enabledCount = state.tasks.filter((task) => task.enabled).length;
    const runningCount = state.tasks.filter((task) => task.isRunning).length;
    const upcoming = getUpcomingTasks();
    return {
      successCount,
      failedCount,
      successRate,
      todayRunning,
      todayCount: todayFinished.length + todayRunning,
      enabledCount,
      runningCount,
      upcoming,
      nextTask: upcoming[0] || null,
    };
  }

  function renderOverview() {
    const now = new Date();
    if (state.tasks.length === 0 && state.runs.length === 0) {
      els.overviewContent.innerHTML = renderOnboarding();
      return;
    }

    const stats = computeOverviewStats();
    const nextTask = stats.nextTask;
    const upcoming = stats.upcoming.slice(0, 5);
    const recentRuns = state.runs.slice(0, 5);
    const todayParts = [];
    if (stats.successRate !== null) todayParts.push(`${stats.successRate}% 成功率`);
    if (stats.todayRunning > 0) todayParts.push(`${stats.todayRunning} 个运行中`);
    if (stats.failedCount > 0) todayParts.push(`${stats.failedCount} 次失败`);
    const todayMeta =
      todayParts.length > 0
        ? todayParts.join(' · ')
        : '今天还没有执行';

    const statsMarkup = `
      <div class="stats-grid">
        <article class="stat-card">
          <div class="stat-head">
            <span class="stat-icon">${icon('overview')}</span>
            <span>全部任务</span>
          </div>
          <div class="stat-value">${state.tasks.length}</div>
          <p class="stat-meta">${stats.enabledCount} 个已启用 · ${state.tasks.length - stats.enabledCount} 个已停用</p>
        </article>
        <article class="stat-card">
          <div class="stat-head">
            <span class="stat-icon is-blue">${icon('zap')}</span>
            <span>已启用</span>
          </div>
          <div class="stat-value">${stats.enabledCount}</div>
          <p class="stat-meta">${stats.runningCount > 0 ? `${stats.runningCount} 个正在运行` : '当前没有运行中的任务'}</p>
        </article>
        <article class="stat-card">
          <div class="stat-head">
            <span class="stat-icon is-amber">${icon('timer')}</span>
            <span>下次执行</span>
          </div>
          <div class="stat-value stat-value--time"${nextTask ? ` data-countdown="${escapeHtml(nextTask.nextRunAt)}"` : ''}>${
            nextTask ? formatCountdown(nextTask.nextRunAt, now) : '—'
          }</div>
          <p class="stat-meta">${nextTask ? escapeHtml(nextTask.name) : '暂无待执行任务'}</p>
        </article>
        <article class="stat-card">
          <div class="stat-head">
            <span class="stat-icon is-violet">${icon('activity')}</span>
            <span>今日执行</span>
          </div>
          <div class="stat-value">${stats.todayCount}</div>
          <p class="stat-meta">${todayMeta}</p>
        </article>
      </div>
    `;

    const upcomingMarkup = upcoming.length
      ? `<div class="timeline">${upcoming.map((task) => renderUpcomingItem(task, now)).join('')}</div>`
      : emptyMini('calendar', '接下来没有安排', '新建一个周期任务，或启用已暂停的任务。');

    const recentMarkup = recentRuns.length
      ? `<div class="recent-list">${recentRuns.map((run) => renderRecentRun(run, now)).join('')}</div>`
      : emptyMini('terminal', '还没有执行记录', '创建任务后，运行结果会出现在这里。');

    els.overviewContent.innerHTML = `
      ${statsMarkup}
      <div class="overview-grid">
        <section class="panel">
          <header class="panel-header">
            <div>
              <p class="panel-kicker">UP NEXT</p>
              <h2>即将执行</h2>
            </div>
            <button type="button" class="text-link" data-action="view" data-view="tasks">
              查看全部 ${icon('arrow-up-right')}
            </button>
          </header>
          ${upcomingMarkup}
        </section>
        <section class="panel">
          <header class="panel-header">
            <div>
              <p class="panel-kicker">RECENT RUNS</p>
              <h2>最近执行</h2>
            </div>
            <button type="button" class="text-link" data-action="view" data-view="runs">
              查看全部 ${icon('arrow-up-right')}
            </button>
          </header>
          ${recentMarkup}
        </section>
      </div>
    `;
  }

  function renderOnboarding() {
    const features = [
      {
        iconName: 'terminal',
        title: '真实命令执行',
        text: '通过 shell 执行命令，支持管道与重定向，并保留完整输出。',
      },
      {
        iconName: 'calendar',
        title: '精确周期调度',
        text: '用 5 位 Cron 表达复杂周期，常用场景一键套用模板。',
      },
      {
        iconName: 'shield',
        title: '本地数据与安全',
        text: '任务和日志保存在本机 data/ 目录，不依赖任何外部服务。',
      },
    ];

    return `
      <div class="onboarding panel">
        <div class="onboarding-visual" aria-hidden="true"><span></span><span></span><span></span></div>
        <div class="onboarding-inner">
          <p class="eyebrow">START HERE</p>
          <h2>让重复的事，<em>自己发生。</em></h2>
          <p class="onboarding-intro">
            时序是一个运行在本机的定时任务管理台。写下一条命令、选好时间，
            它会替你准时执行，并把每一次运行结果留在这里。
          </p>
          <div class="onboarding-actions">
            <button type="button" class="btn btn-primary" data-action="new-task">
              ${icon('plus')}创建第一个任务
            </button>
            <button type="button" class="btn btn-ghost" data-action="view" data-view="runs">
              ${icon('history')}查看执行记录
            </button>
          </div>
          <div class="feature-grid">
            ${features
              .map(
                (feature) => `
                  <article class="feature-card">
                    <span class="feature-icon">${icon(feature.iconName)}</span>
                    <h3>${feature.title}</h3>
                    <p>${feature.text}</p>
                  </article>
                `,
              )
              .join('')}
          </div>
          <p class="onboarding-foot">
            ${icon('shield')}所有任务与日志仅保存在本机 data/ 目录 · 调度时区 ${escapeHtml(getTimezone())}
          </p>
        </div>
      </div>
    `;
  }

  function renderUpcomingItem(task, now) {
    return `
      <div class="timeline-item">
        <div class="timeline-time">
          <strong>${formatAbsolute(task.nextRunAt, 'time', now)}</strong>
          <span>${formatDayLabel(task.nextRunAt, now)}</span>
        </div>
        <div class="timeline-marker"><i></i></div>
        <button type="button" class="timeline-body" data-action="task-open" data-task-id="${escapeHtml(task.id)}">
          <span class="timeline-top">
            <span class="timeline-name">${escapeHtml(task.name)}</span>
            ${task.isRunning ? taskStatusPill(task) : ''}
          </span>
          <span class="timeline-sub">${escapeHtml(task.scheduleLabel || '自定义 Cron 计划')}</span>
        </button>
      </div>
    `;
  }

  function renderRecentRun(run, now) {
    const meta = resolveRunMeta(run.status);
    const iconClass = meta.spin ? 'spin' : '';
    const duration =
      run.status === 'running'
        ? `<span data-live-duration="${escapeHtml(run.startedAt)}">${formatLiveDuration(run.startedAt, now)}</span>`
        : run.status === 'missed'
          ? '—'
          : formatDuration(run.durationMs);
    return `
      <button type="button" class="run-compact" data-action="run-open" data-run-id="${escapeHtml(run.id)}">
        <span class="run-compact-icon tone-${meta.tone}">${icon(meta.icon, iconClass)}</span>
        <span class="run-compact-main">
          <strong>${escapeHtml(run.taskName)}</strong>
          <span>${triggerLabel(run.trigger)} · ${formatAbsolute(run.startedAt, 'short', now)}</span>
        </span>
        <span class="run-compact-meta">
          ${duration}
          ${icon('chevron-right')}
        </span>
      </button>
    `;
  }

  function renderTaskRow(task, now) {
    const lastMeta = task.lastStatus ? resolveRunMeta(task.lastStatus) : null;
    const description = task.description
      ? `<p class="task-desc">${escapeHtml(task.description)}</p>`
      : `<p class="task-desc is-command">${escapeHtml(String(task.command || '').replace(/\s+/g, ' '))}</p>`;
    const scheduleSub =
      task.scheduleType === 'cron'
        ? escapeHtml(task.cronExpression || '')
        : escapeHtml(formatAbsolute(task.runAt, 'long', now));
    const nextMarkup = task.enabled && task.nextRunAt
      ? `<strong class="next-main" data-countdown="${escapeHtml(task.nextRunAt)}">${formatCountdown(task.nextRunAt, now)}</strong>
         <span class="next-abs" data-absolute="short" data-time="${escapeHtml(task.nextRunAt)}">${formatAbsolute(task.nextRunAt, 'short', now)}</span>`
      : `<span class="cell-empty">${task.isRunning ? '正在执行' : task.effectiveStatus === 'completed' ? '任务已完成' : task.effectiveStatus === 'missed' ? '计划已错过' : '—'}</span>`;
    const lastMarkup = lastMeta
      ? `<div class="last-result"><span class="mini-status tone-${lastMeta.tone}">${icon(lastMeta.icon)}${lastMeta.label}</span></div>
         ${task.lastRunAt ? `<span class="last-rel" data-relative="${escapeHtml(task.lastRunAt)}">${formatRelativePast(task.lastRunAt, now)}</span>` : ''}`
      : '<span class="cell-empty">尚未运行</span>';

    const actions = [];
    if (task.isRunning && task.activeRun?.runId) {
      actions.push(`
        <button type="button" class="icon-btn" data-action="run-open" data-run-id="${escapeHtml(task.activeRun.runId)}"
          title="查看实时日志" aria-label="查看实时日志：${escapeHtml(task.name)}">
          ${icon('terminal')}
        </button>
      `);
    } else {
      actions.push(`
        <button type="button" class="icon-btn" data-action="task-run" data-task-id="${escapeHtml(task.id)}"
          title="立即执行" aria-label="立即执行：${escapeHtml(task.name)}">
          ${icon('play')}
        </button>
      `);
    }
    if (canToggleTask(task)) {
      actions.push(`
        <button type="button" class="icon-btn" data-action="task-toggle" data-task-id="${escapeHtml(task.id)}"
          title="${task.enabled ? '暂停任务' : '启用任务'}"
          aria-label="${task.enabled ? '暂停任务' : '启用任务'}：${escapeHtml(task.name)}">
          ${icon('power')}
        </button>
      `);
    }
    actions.push(`
      <button type="button" class="icon-btn" data-action="task-edit" data-task-id="${escapeHtml(task.id)}"
        title="编辑任务" aria-label="编辑任务：${escapeHtml(task.name)}">
        ${icon('pencil')}
      </button>
      <button type="button" class="icon-btn danger" data-action="task-delete" data-task-id="${escapeHtml(task.id)}"
        title="${task.isRunning ? '运行中的任务不能删除' : '删除任务'}"
        aria-label="删除任务：${escapeHtml(task.name)}"
        ${task.isRunning ? 'disabled' : ''}>
        ${icon('trash')}
      </button>
    `);

    return `
      <article class="task-row${task.isRunning ? ' is-running' : ''}" data-task-row data-task-id="${escapeHtml(task.id)}">
        <div class="cell cell-name">
          <button type="button" class="task-name-btn" data-action="task-open" data-task-id="${escapeHtml(task.id)}">
            ${escapeHtml(task.name)}
          </button>
          ${description}
          <div class="task-status-line">${taskStatusPill(task)}</div>
        </div>
        <div class="cell cell-schedule">
          <span class="cell-label">调度计划</span>
          <div class="schedule-main">${escapeHtml(task.scheduleLabel || '自定义 Cron 计划')}</div>
          <div class="schedule-sub">${scheduleSub}</div>
        </div>
        <div class="cell cell-next">
          <span class="cell-label">下次执行</span>
          ${nextMarkup}
        </div>
        <div class="cell cell-last">
          <span class="cell-label">上次结果</span>
          ${lastMarkup}
        </div>
        <div class="task-actions">${actions.join('')}</div>
      </article>
    `;
  }

  function renderTaskList() {
    const visible = getVisibleTasks();
    const table = els.taskList.closest('.task-table');
    if (!table) return;
    table.classList.remove('is-loading');
    table.classList.toggle('is-empty', visible.length === 0);

    if (visible.length === 0) {
      if (state.tasks.length === 0) {
        els.taskList.innerHTML = emptyBlock({
          iconName: 'clock',
          title: '还没有任务',
          text: '创建第一个定时任务，让时序替你守住每个时间点。',
          actionHtml: `<button type="button" class="btn btn-primary" data-action="new-task">${icon('plus')}新建任务</button>`,
        });
      } else {
        els.taskList.innerHTML = emptyBlock({
          iconName: 'search',
          title: '没有匹配的任务',
          text: '换一个关键词，或清除当前筛选条件。',
          actionHtml: `<button type="button" class="btn btn-ghost" data-action="reset-task-filters">${icon('x')}清除筛选</button>`,
        });
      }
      return;
    }

    const now = new Date();
    els.taskList.innerHTML = visible.map((task) => renderTaskRow(task, now)).join('');
  }

  function runPreview(run) {
    if (run.status === 'running') return '正在实时输出，点击查看日志';
    const raw = String(run.stdout || run.stderr || '').replace(/\r/g, '').trim();
    if (!raw) return run.trigger === 'scheduled' ? '由调度器触发' : '由手动触发';
    const line = raw.split('\n').find((entry) => entry.trim()) || raw;
    return line.replace(/\s+/g, ' ').slice(0, 120);
  }

  function renderRunRow(run, now) {
    const meta = resolveRunMeta(run.status);
    const iconClass = meta.spin ? 'spin' : '';
    const durationLabel =
      run.status === 'running'
        ? `<span data-live-duration="${escapeHtml(run.startedAt)}">${formatLiveDuration(run.startedAt, now)}</span>`
        : run.status === 'missed'
          ? '—'
          : formatDuration(run.durationMs);
    return `
      <button type="button" class="run-row${run.status === 'running' ? ' is-running' : ''}" data-action="run-open" data-run-id="${escapeHtml(run.id)}">
        <span class="run-task">
          <span class="run-icon tone-${meta.tone}">${icon(meta.icon, iconClass)}</span>
          <span class="run-task-copy">
            <span class="run-task-name">${escapeHtml(run.taskName)}</span>
            <span class="run-task-sub">${escapeHtml(runPreview(run))}</span>
          </span>
        </span>
        <span class="trigger-pill run-trigger">${triggerLabel(run.trigger)}</span>
        <span class="run-start" data-absolute="short" data-time="${escapeHtml(run.startedAt)}">${formatAbsolute(run.startedAt, 'short', now)}</span>
        <span class="run-duration">${durationLabel}</span>
        <span class="run-chevron">${icon('chevron-right')}</span>
      </button>
    `;
  }

  function renderRunList() {
    const visible = getVisibleRuns();
    const table = els.runList.closest('.run-table');
    if (!table) return;
    table.classList.remove('is-loading');
    table.classList.toggle('is-empty', visible.length === 0);

    if (visible.length === 0) {
      if (state.runs.length === 0) {
        els.runList.innerHTML = emptyBlock({
          iconName: 'terminal',
          title: '还没有执行记录',
          text: '任务运行结束后，输出、耗时和退出码会记录在这里。',
          actionHtml: `<button type="button" class="btn btn-ghost" data-action="new-task">${icon('plus')}创建任务</button>`,
        });
      } else {
        els.runList.innerHTML = emptyBlock({
          iconName: 'search',
          title: '没有匹配的执行记录',
          text: '换一个关键词，或清除当前筛选条件。',
          actionHtml: `<button type="button" class="btn btn-ghost" data-action="reset-run-filters">${icon('x')}清除筛选</button>`,
        });
      }
      return;
    }

    const now = new Date();
    els.runList.innerHTML = visible.map((run) => renderRunRow(run, now)).join('');
  }

  function emptyMini(iconName, title, text) {
    return `
      <div class="empty-mini">
        ${icon(iconName)}
        <strong>${escapeHtml(title)}</strong>
        <p>${escapeHtml(text)}</p>
      </div>
    `;
  }

  function emptyBlock({ iconName, title, text, actionHtml = '' }) {
    return `
      <div class="empty-block">
        <div class="empty-block-icon">${icon(iconName)}</div>
        <h3>${escapeHtml(title)}</h3>
        <p>${escapeHtml(text)}</p>
        ${actionHtml}
      </div>
    `;
  }

  function renderTaskDrawer() {
    const task = findTask(state.openTaskId);
    if (!task) {
      closeModal(els.taskDrawer);
      return;
    }

    const now = new Date();
    const runs = state.runs.filter((run) => run.taskId === task.id).slice(0, 8);
    const taskRuns = state.runs.filter((run) => run.taskId === task.id);
    const canToggle = canToggleTask(task);
    const scheduleCode =
      task.scheduleType === 'cron'
        ? task.cronExpression || ''
        : `计划时间 ${formatAbsolute(task.runAt, 'long', now)}`;
    const nextRunMarkup =
      task.enabled && task.nextRunAt
        ? `<strong data-countdown="${escapeHtml(task.nextRunAt)}">${formatCountdown(task.nextRunAt, now)}</strong>
           <span class="next-abs" data-absolute="short" data-time="${escapeHtml(task.nextRunAt)}">${formatAbsolute(task.nextRunAt, 'short', now)}</span>`
        : '—';
    const lastResultMarkup = task.lastStatus
      ? `<span class="mini-status tone-${resolveRunMeta(task.lastStatus).tone}">
           ${icon(resolveRunMeta(task.lastStatus).icon)}${resolveRunMeta(task.lastStatus).label}
         </span>
         ${task.lastRunAt ? `<span class="last-rel" data-relative="${escapeHtml(task.lastRunAt)}">${formatRelativePast(task.lastRunAt, now)}</span>` : ''}`
      : '尚未执行';

    els.taskDrawerContent.innerHTML = `
      <div class="drawer-header">
        <div>
          <p class="eyebrow">TASK DETAILS</p>
          <h2>${escapeHtml(task.name)}</h2>
          <div class="drawer-status-row">${taskStatusPill(task)}</div>
          ${task.description ? `<p class="modal-subtitle">${escapeHtml(task.description)}</p>` : ''}
        </div>
        <button type="button" class="icon-btn" data-action="close-dialog" aria-label="关闭任务详情" title="关闭">
          ${icon('x')}
        </button>
      </div>
      <div class="drawer-body">
        ${
          task.isRunning
            ? `<div class="running-banner">
                 <span class="spinner"></span>
                 <span>正在执行中${task.activeRun ? `，开始于 ${formatRelativePast(task.activeRun.startedAt, now)}` : ''}</span>
               </div>`
            : ''
        }
        <div class="drawer-actions">
          ${
            task.isRunning && task.activeRun?.runId
              ? `<button type="button" class="btn btn-primary" data-action="run-open" data-run-id="${escapeHtml(task.activeRun.runId)}">
                   ${icon('terminal')}实时日志
                 </button>`
              : `<button type="button" class="btn btn-primary" data-action="task-run" data-task-id="${escapeHtml(task.id)}">
                   ${icon('play')}立即执行
                 </button>`
          }
          <button type="button" class="btn" data-action="task-edit" data-task-id="${escapeHtml(task.id)}">
            ${icon('pencil')}编辑
          </button>
          ${
            canToggle
              ? `<button type="button" class="btn" data-action="task-toggle" data-task-id="${escapeHtml(task.id)}">
                   ${icon('power')}${task.enabled ? '暂停' : '启用'}
                 </button>`
              : ''
          }
        </div>
        <section class="detail-section">
          <h3>调度计划</h3>
          <div class="schedule-card">
            <span class="schedule-card-icon">${icon(task.scheduleType === 'cron' ? 'calendar' : 'clock')}</span>
            <div>
              <strong>${escapeHtml(task.scheduleLabel || '自定义 Cron 计划')}</strong>
              <code>${escapeHtml(scheduleCode)}</code>
            </div>
          </div>
          <dl class="detail-grid">
            <div class="detail-item">
              <dt>下次执行</dt>
              <dd>${nextRunMarkup}</dd>
            </div>
            <div class="detail-item">
              <dt>上次结果</dt>
              <dd>${lastResultMarkup}</dd>
            </div>
            <div class="detail-item">
              <dt>累计运行</dt>
              <dd>${task.runCount || 0} 次</dd>
            </div>
            <div class="detail-item">
              <dt>超时时间</dt>
              <dd>${task.timeoutSec} 秒</dd>
            </div>
            <div class="detail-item">
              <dt>创建时间</dt>
              <dd>${formatAbsolute(task.createdAt, 'long', now)}</dd>
            </div>
            <div class="detail-item">
              <dt>工作目录</dt>
              <dd>${escapeHtml(task.cwd || '服务启动目录')}</dd>
            </div>
          </dl>
        </section>
        <section class="detail-section">
          <div class="section-head">
            <h3>执行命令</h3>
            <button type="button" class="text-link" data-action="copy-command" data-task-id="${escapeHtml(task.id)}">
              ${icon('copy')}复制
            </button>
          </div>
          <pre class="command-block"><code>${escapeHtml(task.command)}</code></pre>
        </section>
        <section class="detail-section">
          <div class="section-head">
            <h3>最近运行</h3>
            ${taskRuns.length > 0 ? `<span class="cell-empty">${runs.length === taskRuns.length ? `${taskRuns.length} 条` : `最近 ${runs.length} 条`}</span>` : ''}
          </div>
          ${
            runs.length > 0
              ? `<div class="drawer-runs">${runs.map((run) => renderDrawerRun(run, now)).join('')}</div>`
              : emptyMini('terminal', '还没有运行记录', '点击上方「立即执行」试试看。')
          }
        </section>
        <div class="drawer-danger">
          <button type="button" class="btn btn-danger-ghost" data-action="task-delete" data-task-id="${escapeHtml(task.id)}"
            ${task.isRunning ? 'disabled' : ''} title="${task.isRunning ? '运行中的任务不能删除' : '删除任务'}">
            ${icon('trash')}删除任务
          </button>
        </div>
      </div>
    `;
  }

  function renderDrawerRun(run, now) {
    const meta = resolveRunMeta(run.status);
    const iconClass = meta.spin ? 'spin' : '';
    const durationLabel =
      run.status === 'running'
        ? `<span data-live-duration="${escapeHtml(run.startedAt)}">${formatLiveDuration(run.startedAt, now)}</span>`
        : run.status === 'missed'
          ? '—'
          : formatDuration(run.durationMs);
    return `
      <button type="button" class="drawer-run" data-action="run-open" data-run-id="${escapeHtml(run.id)}">
        <span class="run-dot tone-${meta.tone}">${icon(meta.icon, iconClass)}</span>
        <span class="drawer-run-main">
          <strong>${meta.label}</strong>
          <span>${triggerLabel(run.trigger)} · ${formatAbsolute(run.startedAt, 'short', now)}</span>
        </span>
        <span class="drawer-run-meta">${durationLabel}</span>
      </button>
    `;
  }

  function renderRunDialog() {
    const live = state.liveRun && state.liveRun.runId === state.openRunId ? state.liveRun : null;
    const run = live ? live.run : findRunForDisplay(state.openRunId);
    if (!run) {
      closeModal(els.runDialog);
      return;
    }

    const now = new Date();
    const meta = resolveRunMeta(run.status);
    const running = run.status === 'running';
    const logsUnavailable = Boolean(live && !live.snapshotLoaded);
    const exitText =
      run.exitCode !== null && run.exitCode !== undefined
        ? String(run.exitCode)
        : run.signal
          ? `信号 ${run.signal}`
          : '—';
    const stdout = String(run.stdout || '');
    const stderr = String(run.stderr || '');
    const durationText = running
      ? `<span data-live-duration="${escapeHtml(run.startedAt)}">${formatLiveDuration(run.startedAt, now)}</span>`
      : run.status === 'missed'
        ? '—'
        : formatDuration(run.durationMs);
    const stdoutText = stdout || (logsUnavailable ? '正在连接实时日志…' : running ? '等待输出…' : '（无标准输出）');
    const stderrText = stderr || (logsUnavailable ? '正在连接实时日志…' : running ? '等待错误输出…' : '（无错误输出）');
    const liveBadge = running
      ? `<span class="live-badge${logsUnavailable ? ' is-connecting' : ''}"><i></i>${logsUnavailable ? '连接中' : '实时'}</span>`
      : '';

    els.runDialogContent.innerHTML = `
      <div class="run-dialog-header">
        <div>
          <span class="status-pill${running ? ' is-running' : ''} tone-${meta.tone}"><i></i>${meta.label}</span>
          <h2 class="run-dialog-title">${escapeHtml(run.taskName)}</h2>
          <p class="run-dialog-sub">${triggerLabel(run.trigger)} · ${formatAbsolute(run.startedAt, 'long', now)}</p>
        </div>
        <button type="button" class="icon-btn" data-action="close-dialog" aria-label="关闭执行详情" title="关闭">
          ${icon('x')}
        </button>
      </div>
      <div class="run-dialog-body">
        <div class="run-summary">
          <div><span>开始时间</span><strong>${formatAbsolute(run.startedAt, 'full', now)}</strong></div>
          <div><span>结束时间</span><strong>${run.finishedAt ? formatAbsolute(run.finishedAt, 'full', now) : '—'}</strong></div>
          <div><span>耗时</span><strong>${durationText}</strong></div>
          <div><span>退出码</span><strong>${escapeHtml(exitText)}</strong></div>
          <div><span>触发方式</span><strong>${triggerLabel(run.trigger)}</strong></div>
          <div><span>计划时间</span><strong>${run.scheduledFor ? formatAbsolute(run.scheduledFor, 'long', now) : '—'}</strong></div>
        </div>
        <section class="log-section">
          <div class="log-header">
            <h3>${icon('terminal')}标准输出${liveBadge}</h3>
            <button type="button" class="text-link" data-action="copy-output" data-run-id="${escapeHtml(run.id)}" data-stream="stdout"
              ${stdout ? '' : 'disabled'}>
              ${icon('copy')}复制
            </button>
          </div>
          <pre class="log${stdout ? '' : ' is-empty'}" data-log-stream="stdout">${escapeHtml(stdoutText)}</pre>
        </section>
        <section class="log-section">
          <div class="log-header">
            <h3>${icon('alert-triangle')}标准错误${liveBadge}</h3>
            <button type="button" class="text-link" data-action="copy-output" data-run-id="${escapeHtml(run.id)}" data-stream="stderr"
              ${stderr ? '' : 'disabled'}>
              ${icon('copy')}复制
            </button>
          </div>
          <pre class="log${stderr ? ' is-error' : ' is-empty'}" data-log-stream="stderr">${escapeHtml(stderrText)}</pre>
        </section>
      </div>
    `;
  }

  function stopLiveTransport(live) {
    if (!live) return;
    if (live.source) {
      try {
        live.source.close();
      } catch {
        // The browser may already have closed the stream.
      }
      live.source = null;
    }
    if (live.pollTimer) {
      clearInterval(live.pollTimer);
      live.pollTimer = null;
    }
  }

  function closeLiveRun() {
    if (!state.liveRun) return;
    stopLiveTransport(state.liveRun);
    state.liveRun = null;
  }

  function captureRunDialogScroll() {
    const body = els.runDialogContent.querySelector('.run-dialog-body');
    const logScroll = {};
    for (const pre of $$('.log[data-log-stream]', els.runDialogContent)) {
      logScroll[pre.dataset.logStream] = pre.scrollTop;
    }
    return { body: body ? body.scrollTop : 0, logs: logScroll };
  }

  function restoreRunDialogScroll(saved) {
    if (!saved) return;
    const body = els.runDialogContent.querySelector('.run-dialog-body');
    if (body) body.scrollTop = saved.body;
    for (const pre of $$('.log[data-log-stream]', els.runDialogContent)) {
      const top = saved.logs[pre.dataset.logStream];
      if (Number.isFinite(top)) pre.scrollTop = top;
    }
  }

  function appendLiveOutput(stream, chunk) {
    const live = state.liveRun;
    if (!live || !chunk) return;
    const key = stream === 'stderr' ? 'stderr' : 'stdout';
    live.run[key] = String(live.run[key] || '') + String(chunk);
    live.snapshotLoaded = true;

    const pre = els.runDialogContent.querySelector(`pre[data-log-stream="${key}"]`);
    if (!pre) return;
    const nearBottom = pre.scrollHeight - pre.scrollTop - pre.clientHeight < 48;
    if (pre.classList.contains('is-empty')) pre.textContent = '';
    pre.classList.remove('is-empty');
    if (key === 'stderr') pre.classList.add('is-error');
    pre.textContent += String(chunk);
    if (nearBottom) pre.scrollTop = pre.scrollHeight;

    const copyButton = els.runDialogContent.querySelector(
      `[data-action="copy-output"][data-stream="${key}"]`,
    );
    if (copyButton) copyButton.disabled = false;
  }

  function mergeRunIntoState(run) {
    const index = state.runs.findIndex((entry) => entry.id === run.id);
    if (index >= 0) {
      state.runs[index] = run;
    } else {
      state.runs.unshift(run);
    }
  }

  function finishLiveRun(run) {
    const live = state.liveRun;
    if (!live || live.runId !== run.id) return;
    stopLiveTransport(live);
    state.liveRun = null;
    mergeRunIntoState(run);
    updateChrome();
    renderCurrentView();
    syncOpenDialogs();
  }

  function startLivePolling(runId) {
    const poll = async () => {
      const live = state.liveRun;
      if (!live || live.runId !== runId) return;
      try {
        const data = await api(`/api/runs/${encodeURIComponent(runId)}`);
        if (!state.liveRun || state.liveRun.runId !== runId) return;
        const run = data.run;
        if (run.status === 'running') {
          const saved = captureRunDialogScroll();
          state.liveRun.run = run;
          state.liveRun.snapshotLoaded = true;
          renderRunDialog();
          restoreRunDialogScroll(saved);
        } else {
          finishLiveRun(run);
        }
      } catch {
        // The next interval will try again.
      }
    };

    state.liveRun.pollTimer = setInterval(() => {
      void poll();
    }, 1000);
    void poll();
  }

  function openLiveRun(run) {
    closeLiveRun();
    state.openRunId = run.id;
    state.liveRun = {
      runId: run.id,
      run: {
        ...run,
        status: 'running',
        active: true,
        finishedAt: null,
        exitCode: null,
        signal: null,
        stdout: run.stdout || '',
        stderr: run.stderr || '',
      },
      source: null,
      pollTimer: null,
      snapshotLoaded: Boolean(run.stdout || run.stderr),
    };

    renderRunDialog();
    openModal(els.runDialog);

    if (typeof window.EventSource === 'undefined') {
      startLivePolling(run.id);
      return;
    }

    const source = new EventSource(`/api/runs/${encodeURIComponent(run.id)}/stream`);
    state.liveRun.source = source;
    source.onmessage = (event) => {
      let payload;
      try {
        payload = JSON.parse(event.data);
      } catch {
        return;
      }

      const live = state.liveRun;
      if (!live || live.runId !== run.id) return;

      if (payload.type === 'snapshot') {
        const saved = captureRunDialogScroll();
        live.run = { ...payload.run, active: true };
        live.snapshotLoaded = true;
        renderRunDialog();
        restoreRunDialogScroll(saved);
      } else if (payload.type === 'output') {
        appendLiveOutput(payload.stream, payload.chunk);
      } else if (payload.type === 'final') {
        finishLiveRun(payload.run);
      }
    };
    source.onerror = () => {
      // EventSource reconnects automatically. A reconnect receives a fresh
      // snapshot, so no manual recovery is required here.
    };
  }

  function openTaskDrawer(taskId) {
    if (!findTask(taskId)) return;
    state.openTaskId = taskId;
    renderTaskDrawer();
    openModal(els.taskDrawer);
  }

  async function openRunDialog(runId) {
    let run = findRunForDisplay(runId);
    if (!run) {
      try {
        const data = await api(`/api/runs/${encodeURIComponent(runId)}`);
        run = data.run;
      } catch {
        showToast('执行记录不存在', 'error');
        return;
      }
    }

    if (run.status === 'running' || run.active) {
      openLiveRun(run);
      return;
    }

    closeLiveRun();
    state.openRunId = runId;
    renderRunDialog();
    openModal(els.runDialog);
  }

  function syncOpenDialogs() {
    if (els.taskDrawer.open) {
      if (!state.openTaskId || !findTask(state.openTaskId)) {
        closeModal(els.taskDrawer);
      } else {
        const scrollTop = els.taskDrawerContent.scrollTop;
        renderTaskDrawer();
        els.taskDrawerContent.scrollTop = scrollTop;
      }
    }

    if (els.runDialog.open) {
      if (state.liveRun && state.liveRun.runId === state.openRunId) {
        const finished = findRun(state.openRunId);
        if (finished && finished.status !== 'running') finishLiveRun(finished);
      } else if (!state.openRunId || !findRunForDisplay(state.openRunId)) {
        closeModal(els.runDialog);
      } else {
        const previousBody = els.runDialogContent.querySelector('.run-dialog-body');
        const scrollTop = previousBody ? previousBody.scrollTop : 0;
        renderRunDialog();
        const nextBody = els.runDialogContent.querySelector('.run-dialog-body');
        if (nextBody) nextBody.scrollTop = scrollTop;
      }
    }
  }

  // Task form

  function fieldElement(field) {
    if (!field) return null;
    if (field === 'scheduleType') {
      return state.formMode === 'cron' ? els.cronInput : els.runAt;
    }
    const id = FORM_FIELD_IDS[field];
    return id ? document.getElementById(id) : null;
  }

  function clearTaskFormError() {
    if (!els.taskFormError) return;
    els.taskFormError.hidden = true;
    els.taskFormError.textContent = '';
    for (const input of $$('.invalid, [aria-invalid="true"]', els.taskForm)) {
      input.classList.remove('invalid');
      input.removeAttribute('aria-invalid');
    }
  }

  function showTaskFormError(message, field = null) {
    els.taskFormError.hidden = false;
    els.taskFormError.textContent = message;

    for (const input of $$('.invalid, [aria-invalid="true"]', els.taskForm)) {
      input.classList.remove('invalid');
      input.removeAttribute('aria-invalid');
    }

    let input = fieldElement(field);
    if (field === 'cwd' || field === 'timeoutSec') {
      els.advancedSettings.open = true;
    }
    if (!input && field === 'scheduleType') {
      input = state.formMode === 'cron' ? els.cronInput : els.runAt;
    }

    if (input) {
      input.classList.add('invalid');
      input.setAttribute('aria-invalid', 'true');
      input.focus({ preventScroll: false });
      input.scrollIntoView({ block: 'center', behavior: 'smooth' });
    } else {
      els.taskFormError.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
    }
  }

  function defaultOnceInput() {
    const future = getDateParts(new Date(Date.now() + 86400000));
    return `${future.year}-${pad2(future.month)}-${pad2(future.day)}T09:00`;
  }

  function updatePresetState() {
    const expression = els.cronInput.value.trim();
    for (const button of $$('.preset-chip')) {
      button.classList.toggle('is-active', button.dataset.cron === expression);
    }
  }

  function setScheduleMode(mode) {
    if (mode !== 'cron' && mode !== 'once') return;
    state.formMode = mode;
    for (const button of $$('[data-action="schedule-mode"]')) {
      const active = button.dataset.mode === mode;
      button.classList.toggle('is-active', active);
      button.setAttribute('aria-pressed', String(active));
    }
    els.cronFields.hidden = mode !== 'cron';
    els.onceFields.hidden = mode !== 'once';

    if (mode === 'once') {
      state.previewSeq += 1;
      if (state.previewTimer) clearTimeout(state.previewTimer);
      state.previewTimer = null;
      if (!els.runAt.value) els.runAt.value = defaultOnceInput();
    } else {
      if (!els.cronInput.value.trim()) els.cronInput.value = '0 9 * * *';
      schedulePreview(0);
    }
    updatePresetState();
  }

  function schedulePreview(delay = 280) {
    if (state.formMode !== 'cron') return;
    if (state.previewTimer) clearTimeout(state.previewTimer);
    state.previewTimer = setTimeout(() => {
      state.previewTimer = null;
      void loadCronPreview();
    }, delay);
  }

  function renderCronPreview(result) {
    if (!result.valid) {
      els.cronPreview.className = 'cron-preview is-invalid';
      els.cronPreview.innerHTML = `
        <div class="cron-preview-row">
          <span class="cron-preview-badge is-error">${icon('alert-triangle')}${escapeHtml(result.error || 'Cron 表达式无效')}</span>
        </div>
      `;
      return;
    }

    const times = (result.nextRuns || [])
      .map((iso) => `<span class="time-chip">${escapeHtml(formatAbsolute(iso, 'short'))}</span>`)
      .join('');
    els.cronPreview.className = 'cron-preview is-valid';
    els.cronPreview.innerHTML = `
      <div class="cron-preview-row">
        <span class="cron-preview-badge">${icon('check-circle')}${escapeHtml(result.description || '计划有效')}</span>
      </div>
      <div class="cron-preview-times">${times}</div>
    `;
  }

  async function loadCronPreview() {
    if (state.formMode !== 'cron' || !els.taskDialog.open) return;
    const expression = els.cronInput.value.trim();
    const sequence = ++state.previewSeq;
    updatePresetState();

    if (!expression) {
      els.cronPreview.className = 'cron-preview';
      els.cronPreview.innerHTML = '<span class="cron-preview-hint">输入表达式后显示下次执行时间</span>';
      return;
    }

    if (state.previewCache.has(expression)) {
      renderCronPreview(state.previewCache.get(expression));
      return;
    }

    els.cronPreview.className = 'cron-preview';
    els.cronPreview.innerHTML = `
      <span class="cron-preview-loading"><span class="spinner"></span>正在校验计划…</span>
    `;

    try {
      const result = await api('/api/cron/preview', {
        method: 'POST',
        body: { expression },
      });
      if (state.previewCache.size > 80) state.previewCache.clear();
      state.previewCache.set(expression, result);
      if (
        sequence !== state.previewSeq ||
        state.formMode !== 'cron' ||
        els.cronInput.value.trim() !== expression
      ) {
        return;
      }
      renderCronPreview(result);
    } catch {
      if (sequence !== state.previewSeq || state.formMode !== 'cron') return;
      els.cronPreview.className = 'cron-preview is-invalid';
      els.cronPreview.innerHTML = `
        <div class="cron-preview-row">
          <span class="cron-preview-badge is-error">${icon('alert-triangle')}暂时无法校验，请稍后重试</span>
        </div>
      `;
    }
  }

  function setFormSubmitting(submitting) {
    state.submittingForm = submitting;
    els.taskSubmit.disabled = submitting;
    if (submitting) {
      els.taskSubmitText.textContent = '保存中…';
    } else {
      els.taskSubmitText.textContent = state.editingTaskId ? '保存修改' : '创建任务';
    }
  }

  function openTaskForm(task = null) {
    if (els.taskDialog.open) return;
    if (els.taskDrawer.open) closeModal(els.taskDrawer);

    state.editingTaskId = task ? task.id : null;
    state.submittingForm = false;
    if (state.previewTimer) clearTimeout(state.previewTimer);
    state.previewTimer = null;
    state.previewSeq += 1;

    els.taskForm.reset();
    clearTaskFormError();
    els.taskSubmit.disabled = false;
    els.taskDialogEyebrow.textContent = task ? 'EDIT TASK' : 'NEW TASK';
    els.taskDialogTitle.textContent = task ? '编辑任务' : '新建任务';
    els.taskSubmitText.textContent = task ? '保存修改' : '创建任务';
    els.taskEnabledLabel.textContent = task ? '保存后立即启用' : '创建后立即启用';

    els.taskName.value = task?.name || '';
    els.taskDescription.value = task?.description || '';
    els.taskCommand.value = task?.command || '';
    els.taskCwd.value = task?.cwd || '';
    els.taskTimeout.value = String(task?.timeoutSec ?? 300);
    els.taskEnabled.checked = task ? Boolean(task.enabled) : true;
    els.advancedSettings.open = Boolean(task && (task.cwd || Number(task.timeoutSec) !== 300));

    if (task) {
      if (task.scheduleType === 'once') {
        els.runAt.value = isoToLocalInput(task.runAt);
      } else {
        els.cronInput.value = task.cronExpression || '';
      }
    } else {
      els.cronInput.value = '0 9 * * *';
    }

    setScheduleMode(task?.scheduleType === 'once' ? 'once' : 'cron');
    els.taskForm.querySelector('.modal-body').scrollTop = 0;
    openModal(els.taskDialog);
    requestAnimationFrame(() => {
      els.taskName.focus();
    });
  }

  function collectTaskPayload() {
    const name = els.taskName.value.trim();
    if (!name) return { error: ['请填写任务名称', 'name'] };

    const command = els.taskCommand.value.trim();
    if (!command) return { error: ['请填写执行命令', 'command'] };

    const timeoutRaw = els.taskTimeout.value.trim();
    let timeoutSec = 300;
    if (timeoutRaw !== '') {
      timeoutSec = Number(timeoutRaw);
      if (!Number.isInteger(timeoutSec) || timeoutSec < 1 || timeoutSec > 86400) {
        return { error: ['超时时间必须是 1 到 86400 之间的整数秒', 'timeoutSec'] };
      }
    }

    const payload = {
      name,
      description: els.taskDescription.value.trim(),
      command,
      cwd: els.taskCwd.value.trim(),
      timeoutSec,
      enabled: els.taskEnabled.checked,
      scheduleType: state.formMode,
    };

    if (state.formMode === 'cron') {
      const expression = els.cronInput.value.trim();
      if (!expression) return { error: ['请填写 Cron 表达式', 'cronExpression'] };
      payload.cronExpression = expression;
    } else {
      const localValue = els.runAt.value;
      if (!localValue) return { error: ['请选择执行时间', 'runAt'] };
      const iso = localInputToIso(localValue);
      if (!iso) return { error: ['执行时间格式无效', 'runAt'] };
      payload.runAt = iso;
    }

    return { payload };
  }

  async function submitTaskForm(event) {
    event.preventDefault();
    if (state.submittingForm) return;
    clearTaskFormError();

    const collected = collectTaskPayload();
    if (collected.error) {
      showTaskFormError(collected.error[0], collected.error[1]);
      return;
    }

    const editingId = state.editingTaskId;
    setFormSubmitting(true);

    try {
      await api(editingId ? `/api/tasks/${encodeURIComponent(editingId)}` : '/api/tasks', {
        method: editingId ? 'PATCH' : 'POST',
        body: collected.payload,
      });
      closeModal(els.taskDialog);
      showToast(editingId ? '任务已更新' : '任务已创建', 'success');
      await refresh().catch(() => {});
    } catch (error) {
      showTaskFormError(error.message || '保存失败，请稍后重试', error.field || null);
    } finally {
      setFormSubmitting(false);
    }
  }

  // Task and run actions

  async function handleRunTask(taskId, button) {
    const task = findTask(taskId);
    if (!task) return;
    if (button) button.disabled = true;
    try {
      await api(`/api/tasks/${encodeURIComponent(taskId)}/run`, { method: 'POST' });
      showToast(`已开始执行「${task.name}」`, 'success');
      await refresh().catch(() => {});
    } catch (error) {
      showToast(error.message || '无法启动任务', 'error');
    } finally {
      if (button && button.isConnected) button.disabled = false;
    }
  }

  async function handleToggleTask(taskId) {
    const task = findTask(taskId);
    if (!task) return;
    try {
      const result = await api(`/api/tasks/${encodeURIComponent(taskId)}/toggle`, { method: 'POST' });
      const enabled = Boolean(result?.task?.enabled);
      showToast(enabled ? `已启用「${task.name}」` : `已暂停「${task.name}」`, 'success');
      await refresh().catch(() => {});
    } catch (error) {
      showToast(error.message || '无法更新任务状态', 'error');
    }
  }

  function openConfirmDialog(taskId) {
    const task = findTask(taskId);
    if (!task) return;
    if (task.isRunning) {
      showToast('任务正在运行，请等待本次执行结束后再删除', 'error');
      return;
    }

    state.pendingDeleteId = task.id;
    state.submittingDelete = false;
    els.confirmDeleteBtn.disabled = false;
    els.confirmDeleteText.textContent = '删除任务';
    els.confirmMessage.innerHTML = `确定删除任务 <strong>${escapeHtml(task.name)}</strong>？<br>删除后调度会立即停止，历史执行记录会保留。此操作不可撤销。`;
    openModal(els.confirmDialog);
  }

  function restoreConfirmButton() {
    els.confirmDeleteBtn.disabled = false;
    els.confirmDeleteText.textContent = '删除任务';
  }

  async function confirmDelete() {
    if (state.submittingDelete) return;
    const deletingId = state.pendingDeleteId;
    if (!deletingId) return;
    const task = findTask(deletingId);

    state.submittingDelete = true;
    els.confirmDeleteBtn.disabled = true;
    els.confirmDeleteText.textContent = '正在删除…';

    try {
      await api(`/api/tasks/${encodeURIComponent(deletingId)}`, { method: 'DELETE' });
      closeModal(els.confirmDialog);
      if (state.openTaskId === deletingId) closeModal(els.taskDrawer);
      showToast(`已删除「${task?.name || '任务'}」`, 'success');
      await refresh().catch(() => {});
    } catch (error) {
      showToast(error.message || '删除失败，请稍后重试', 'error');
    } finally {
      state.submittingDelete = false;
      restoreConfirmButton();
    }
  }

  async function copyCommand(taskId) {
    const task = findTask(taskId);
    if (!task) return;
    const copied = await copyToClipboard(task.command);
    showToast(copied ? '命令已复制' : '复制失败，请手动选择命令文本', copied ? 'success' : 'error');
  }

  async function copyRunOutput(runId, stream) {
    const run =
      state.liveRun && state.liveRun.runId === runId ? state.liveRun.run : findRun(runId);
    if (!run) return;
    const text = stream === 'stderr' ? run.stderr : run.stdout;
    if (!text) return;
    const copied = await copyToClipboard(text);
    showToast(copied ? '输出已复制' : '复制失败，请手动选择输出文本', copied ? 'success' : 'error');
  }

  // Navigation and chrome

  function saveView(view) {
    try {
      window.localStorage.setItem(VIEW_STORAGE_KEY, view);
    } catch {
      // Private mode or storage disabled; the view still works in memory.
    }
  }

  function getSavedView() {
    try {
      const value = window.localStorage.getItem(VIEW_STORAGE_KEY);
      return VIEWS.includes(value) ? value : 'overview';
    } catch {
      return 'overview';
    }
  }

  function switchView(view) {
    if (!VIEWS.includes(view)) return;
    state.view = view;
    saveView(view);
    updateChrome();
    if (state.loaded) renderCurrentView();
    window.scrollTo({ top: 0, behavior: 'auto' });
  }

  function updateChrome() {
    if (!state.loaded) {
      // Chrome can still show a meaningful title and view before data arrives.
    }
    const meta = PAGE_META[state.view] || PAGE_META.overview;
    els.pageEyebrow.textContent = meta.eyebrow;
    els.pageTitle.textContent = meta.title;
    els.pageSubtitle.textContent = meta.subtitle;
    document.title = `${meta.title} · 时序`;

    for (const button of els.navButtons) {
      const active = button.dataset.view === state.view;
      button.classList.toggle('is-active', active);
      if (active) button.setAttribute('aria-current', 'page');
      else button.removeAttribute('aria-current');
    }

    for (const section of els.viewSections) {
      const active = section.id === `view-${state.view}`;
      section.hidden = !active;
      section.classList.toggle('is-active', active);
    }

    els.navTaskCount.textContent = String(state.tasks.length);
    els.navRunCount.textContent = String(state.runs.length);
    els.timezoneLabel.textContent = getTimezone();
    els.formTimezoneLabel.textContent = getTimezone();

    const schedulerRunning = state.config.schedulerRunning !== false;
    els.schedulerLabel.textContent = state.connectionLost
      ? '连接中断'
      : schedulerRunning
        ? '调度器运行中'
        : '调度器未运行';
    if (els.schedulerPulse) {
      els.schedulerPulse.classList.toggle('is-offline', !schedulerRunning || state.connectionLost);
    }
  }

  function renderCurrentView() {
    if (!state.loaded) return;
    if (state.view === 'overview') {
      renderOverview();
    } else if (state.view === 'tasks') {
      renderTaskControls();
      renderTaskList();
    } else if (state.view === 'runs') {
      renderRunControls();
      renderRunList();
    }
    tickClocks();
  }

  function tickClocks(now = new Date()) {
    if (els.clockDate && els.clockTime) {
      els.clockDate.textContent = formatAbsolute(now, 'clockDate', now);
      els.clockTime.textContent = formatAbsolute(now, 'clockTime', now);
    }

    for (const element of $$('[data-countdown]')) {
      element.textContent = formatCountdown(element.dataset.countdown, now);
    }
    for (const element of $$('[data-relative]')) {
      element.textContent = formatRelativePast(element.dataset.relative, now);
    }
    for (const element of $$('[data-live-duration]')) {
      element.textContent = formatLiveDuration(element.dataset.liveDuration, now);
    }
    for (const element of $$('[data-time]')) {
      element.textContent = formatAbsolute(element.dataset.time, element.dataset.absolute || 'short', now);
    }
  }

  // Data loading

  async function refresh() {
    if (state.refreshInFlight) {
      state.refreshQueued = true;
      return state.refreshInFlight;
    }

    state.refreshInFlight = (async () => {
      try {
        const [tasksPayload, runsPayload] = await Promise.all([
          api('/api/tasks'),
          api('/api/runs?limit=500'),
        ]);

        state.tasks = Array.isArray(tasksPayload.tasks) ? tasksPayload.tasks : [];
        state.runs = Array.isArray(runsPayload.runs) ? runsPayload.runs : [];
        if (tasksPayload.timezone) state.config.timezone = tasksPayload.timezone;
        state.config.schedulerRunning = tasksPayload.schedulerRunning !== false;

        state.loaded = true;
        state.loadError = null;
        state.connectionLost = false;
        setBootError(null);

        updateChrome();
        renderCurrentView();
        syncOpenDialogs();
        tickClocks();
      } catch (error) {
        const message = error?.message || '无法加载数据';
        if (!state.connectionLost) {
          state.connectionLost = true;
          setBootError(`无法连接到本地服务：${message}`);
          if (!state.loaded) {
            state.loadError = message;
            renderUnavailable(message);
          }
        }
        updateChrome();
        throw error;
      }
    })();

    try {
      await state.refreshInFlight;
    } finally {
      state.refreshInFlight = null;
      if (state.refreshQueued) {
        state.refreshQueued = false;
        scheduleRefresh(0);
      }
    }
  }

  function scheduleRefresh(delay = 90) {
    if (state.refreshTimer) clearTimeout(state.refreshTimer);
    state.refreshTimer = setTimeout(() => {
      state.refreshTimer = null;
      refresh().catch(() => {});
    }, delay);
  }

  async function initData() {
    if (state.bootstrapInFlight) return;
    state.bootstrapInFlight = true;

    try {
      if (!state.loaded) renderLoading();
      const config = await api('/api/config');
      state.config = {
        ...state.config,
        ...config,
      };
      updateChrome();
      await refresh();
      connectEvents();
    } catch (error) {
      const message = error?.message || '无法连接本地服务';
      if (!state.connectionLost) {
        state.connectionLost = true;
        setBootError(`无法连接到本地服务：${message}`);
      }
      if (!state.loaded) {
        state.loadError = message;
        renderUnavailable(message);
      }
      updateChrome();
    } finally {
      state.bootstrapInFlight = false;
    }
  }

  function connectEvents() {
    if (state.sse || typeof window.EventSource === 'undefined') return;
    const source = new EventSource('/api/events');
    let hadError = false;
    state.sse = source;

    source.onmessage = (event) => {
      let payload;
      try {
        payload = JSON.parse(event.data);
      } catch {
        return;
      }
      if (payload?.type === 'connected') return;
      scheduleRefresh(80);
    };
    source.onerror = () => {
      hadError = true;
    };
    source.onopen = () => {
      if (hadError) {
        hadError = false;
        scheduleRefresh(0);
      }
    };
  }

  function startTimers() {
    setInterval(() => tickClocks(), 1000);
    setInterval(() => {
      if (document.visibilityState === 'visible' && state.loaded) scheduleRefresh(0);
    }, 20000);
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible' && state.loaded) scheduleRefresh(0);
    });
  }

  // Event wiring

  async function runAction(action, element) {
    switch (action) {
      case 'view':
        switchView(element.dataset.view);
        break;
      case 'new-task':
        openTaskForm();
        break;
      case 'task-open':
        openTaskDrawer(element.dataset.taskId);
        break;
      case 'task-run':
        await handleRunTask(element.dataset.taskId, element);
        break;
      case 'task-toggle':
        await handleToggleTask(element.dataset.taskId);
        break;
      case 'task-edit': {
        const task = findTask(element.dataset.taskId);
        if (task) openTaskForm(task);
        break;
      }
      case 'task-delete':
        openConfirmDialog(element.dataset.taskId);
        break;
      case 'task-filter':
        setTaskFilter(element.dataset.filter);
        break;
      case 'run-filter':
        setRunFilter(element.dataset.filter);
        break;
      case 'run-open':
        await openRunDialog(element.dataset.runId);
        break;
      case 'close-dialog':
        closeDialogSafely(element.closest('dialog'));
        break;
      case 'confirm-delete':
        await confirmDelete();
        break;
      case 'schedule-mode':
        setScheduleMode(element.dataset.mode);
        clearTaskFormError();
        break;
      case 'preset': {
        const expression = element.dataset.cron || '';
        if (!expression) break;
        els.cronInput.value = expression;
        setScheduleMode('cron');
        clearTaskFormError();
        updatePresetState();
        schedulePreview(0);
        break;
      }
      case 'copy-command':
        await copyCommand(element.dataset.taskId);
        break;
      case 'copy-output':
        await copyRunOutput(element.dataset.runId, element.dataset.stream);
        break;
      case 'reset-task-filters':
        resetTaskFilters();
        break;
      case 'reset-run-filters':
        resetRunFilters();
        break;
      case 'retry':
        await initData();
        break;
      case 'toggle-theme':
        toggleTheme();
        break;
      default:
        break;
    }
  }

  async function onDocumentClick(event) {
    const target = event.target instanceof Element ? event.target : null;
    if (!target) return;

    const actionElement = target.closest('[data-action]');
    if (actionElement) {
      event.preventDefault();
      try {
        await runAction(actionElement.dataset.action, actionElement);
      } catch (error) {
        showToast(error?.message || '操作失败，请稍后重试', 'error');
      }
      return;
    }

    const row = target.closest('[data-task-row]');
    if (row && !target.closest('button, a, input, textarea, label, select')) {
      openTaskDrawer(row.dataset.taskId);
    }
  }

  function bindEvents() {
    document.addEventListener('click', onDocumentClick);

    els.taskSearch.addEventListener('input', () => {
      state.taskQuery = els.taskSearch.value;
      if (state.loaded) renderTaskList();
    });
    els.runSearch.addEventListener('input', () => {
      state.runQuery = els.runSearch.value;
      if (state.loaded) renderRunList();
    });

    els.taskForm.addEventListener('submit', submitTaskForm);
    els.taskForm.addEventListener('input', (event) => {
      const input = event.target;
      if (input instanceof HTMLElement) {
        input.classList.remove('invalid');
        input.removeAttribute('aria-invalid');
      }
      if (
        els.taskFormError &&
        !els.taskFormError.hidden &&
        !els.taskForm.querySelector('.invalid, [aria-invalid="true"]')
      ) {
        els.taskFormError.hidden = true;
        els.taskFormError.textContent = '';
      }
      if (input === els.cronInput) {
        updatePresetState();
        schedulePreview();
      }
    });

    els.taskDialog.addEventListener('cancel', (event) => {
      if (state.submittingForm) event.preventDefault();
    });
    els.confirmDialog.addEventListener('cancel', (event) => {
      if (state.submittingDelete) event.preventDefault();
    });

    els.taskDialog.addEventListener('close', () => {
      state.editingTaskId = null;
      state.submittingForm = false;
      if (state.previewTimer) clearTimeout(state.previewTimer);
      state.previewTimer = null;
      state.previewSeq += 1;
      els.taskSubmit.disabled = false;
      els.taskSubmitText.textContent = '创建任务';
      syncBodyScrollLock();
    });
    els.taskDrawer.addEventListener('close', () => {
      state.openTaskId = null;
      syncBodyScrollLock();
    });
    els.runDialog.addEventListener('close', () => {
      closeLiveRun();
      state.openRunId = null;
      syncBodyScrollLock();
    });
    els.confirmDialog.addEventListener('close', () => {
      state.pendingDeleteId = null;
      state.submittingDelete = false;
      restoreConfirmButton();
      syncBodyScrollLock();
    });

    for (const dialog of $$('dialog[data-backdrop-close]')) {
      dialog.addEventListener('click', (event) => {
        if (event.target === dialog) closeDialogSafely(dialog);
      });
    }
  }

  function cacheElements() {
    els.overviewContent = $('#overview-content');
    els.taskList = $('#task-list');
    els.runList = $('#run-list');
    els.taskSearch = $('#task-search');
    els.runSearch = $('#run-search');
    els.pageEyebrow = $('#page-eyebrow');
    els.pageTitle = $('#page-title');
    els.pageSubtitle = $('#page-subtitle');
    els.bootError = $('#boot-error');
    els.bootErrorText = $('#boot-error-text');
    els.clockDate = $('#clock-date');
    els.clockTime = $('#clock-time');
    els.schedulerLabel = $('#scheduler-label');
    els.schedulerPulse = $('#scheduler-pulse');
    els.themeToggle = $('#theme-toggle');
    els.themeToggleLabel = $('#theme-toggle-label');
    els.timezoneLabel = $('#timezone-label');
    els.navTaskCount = $('#nav-task-count');
    els.navRunCount = $('#nav-run-count');
    els.toastRoot = $('#toast-root');
    els.navButtons = $$('.nav-item');
    els.viewSections = $$('.view');

    els.taskDialog = $('#task-dialog');
    els.taskForm = $('#task-form');
    els.taskFormError = $('#task-form-error');
    els.taskDialogEyebrow = $('#task-dialog-eyebrow');
    els.taskDialogTitle = $('#task-dialog-title');
    els.taskSubmit = $('#task-submit');
    els.taskSubmitText = $('#task-submit-text');
    els.taskName = $('#task-name');
    els.taskDescription = $('#task-description');
    els.taskCommand = $('#task-command');
    els.taskCwd = $('#task-cwd');
    els.taskTimeout = $('#task-timeout');
    els.taskEnabled = $('#task-enabled');
    els.taskEnabledLabel = $('#task-enabled-label');
    els.cronFields = $('#cron-fields');
    els.onceFields = $('#once-fields');
    els.cronInput = $('#cron-input');
    els.runAt = $('#run-at');
    els.cronPreview = $('#cron-preview');
    els.advancedSettings = $('#advanced-settings');
    els.formTimezoneLabel = $('#form-timezone-label');

    els.taskDrawer = $('#task-drawer');
    els.taskDrawerContent = $('#task-drawer-content');
    els.runDialog = $('#run-dialog');
    els.runDialogContent = $('#run-dialog-content');
    els.confirmDialog = $('#confirm-dialog');
    els.confirmMessage = $('#confirm-message');
    els.confirmDeleteBtn = $('#confirm-delete-btn');
    els.confirmDeleteText = $('#confirm-delete-text');
  }

  function init() {
    cacheElements();
    state.view = getSavedView();
    applyTheme(getTheme());
    watchSystemTheme();
    bindEvents();
    updateChrome();
    renderLoading();
    tickClocks();
    startTimers();
    void initData();
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init, { once: true });
  } else {
    init();
  }
})();
