'use strict';

const app = document.querySelector('#app');
const account = document.querySelector('#account');
const notice = document.querySelector('#notice');
const config = window.LAB_CONFIG;
const siteName = '李剑锋课题组仪器预约';
const labelStatus = { available: '可预约', maintenance: '维护中', unavailable: '停用' };
const positions = ['博士', '硕士', '博后', '科研助理', '本科生'].map(value => [value, value]);
const studentFields = [
  ['student_number', '学号', true, 40],
  ['full_name', '姓名', true, 80],
  ['group_name', '隶属小组', true, 80],
  ['supervisor', '主导师', true, 80],
  ['co_supervisor', '副导师', false, 80],
  ['position', '职称 / 身份', false, positions],
  ['phone', '联系电话', true, 40, 'tel'],
];
const instrumentFields = [
  ['name', '仪器名称', true, 100],
  ['model', '规格型号', true, 100],
  ['location', '存放地点', true, 120],
  ['group_name', '隶属小组', false, 80],
  ['manager', '管理员', true, 80],
  ['phone', '联系电话', true, 40, 'tel'],
  ['status', '当前状态', true, Object.entries(labelStatus)],
  ['notes', '其他备注', false, 1500, 'textarea'],
];

let client;
let userId;
let profile;
let zone;
let instruments = [];
let bookings = [];
let permissions = [];
let students = [];
let tab = 'instruments';
let authView = 'login';
let filter = 'upcoming';
let editor = null;
let authGeneration = 0;
let dataGeneration = 0;
let recovery = false;
let pendingAction = null;

function escape(value) {
  return String(value ?? '').replace(/[&<>"']/g, character =>
    ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[character]);
}

function button(label, action, id = '', style = '') {
  return `<button type="button" data-action="${action}" data-id="${escape(id)}" class="${style}">${label}</button>`;
}

function options(choices, selected) {
  return choices.map(([value, label]) => `<option value="${escape(value)}" ${value === selected ? 'selected' : ''}>${escape(label)}</option>`).join('');
}

function field([name, label, required, detail, type = 'text'], value = '') {
  const attrs = `name="${name}" ${required ? 'required' : ''}`;
  let control;
  if (Array.isArray(detail)) {
    control = `<select ${attrs}>${options([['', required ? '请选择' : '未填写'], ...detail], value)}</select>`;
  } else if (type === 'textarea') {
    control = `<textarea ${attrs} maxlength="${detail}">${escape(value)}</textarea>`;
  } else {
    control = `<input ${attrs} type="${type}" maxlength="${detail}" value="${escape(value)}">`;
  }
  return `<label class="${type === 'textarea' ? 'full' : ''}">${label}${required ? ' *' : ''}${control}</label>`;
}

function display(message, error = false) {
  notice.hidden = !message;
  notice.textContent = message;
  notice.classList.toggle('error', error);
}

function checked({ data, error }) {
  if (error) throw error;
  return data;
}

function readableError(error) {
  if (error.message === 'Failed to fetch' || error.name === 'TypeError') return '连接失败，请检查网络后重试。';
  if (error.code === 'invalid_credentials') return '邮箱或密码不正确。';
  if (error.code === 'email_not_confirmed') return '请先在邮箱中确认账号。';
  if (error.code === 'unexpected_failure' && error.message?.includes('Database error')) {
    return '注册资料未能保存。请确认学号未被注册、必填项完整，或联系老师。';
  }
  if (/email address not authorized|Error sending/i.test(error.message)) return '邮件发送失败，请联系老师检查邮件配置。';
  return error.message || '操作失败，请重试。';
}

async function list(table) {
  const rows = [];
  const sortColumns = table === 'instrument_permissions' ? ['student_id', 'instrument_id'] : ['id'];
  const pageSize = 500;
  for (let offset = 0; ; offset += pageSize) {
    let query = client.from(table).select('*');
    for (const column of sortColumns) query = query.order(column);
    const page = checked(await query.range(offset, offset + pageSize - 1));
    rows.push(...page);
    if (page.length < pageSize) return rows;
  }
}

function rpc(name, params) {
  return client.rpc(name, params).then(checked);
}

function admin() {
  return profile?.role === 'admin';
}

function activeInstruments() {
  return instruments.filter(item => !item.archived_at);
}

function localInput(value, includeSeconds = false) {
  const parts = new Intl.DateTimeFormat('sv-SE', {
    timeZone: zone, year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
    ...(includeSeconds ? { second: '2-digit' } : {}),
  }).formatToParts(new Date(value));
  const get = type => parts.find(part => part.type === type).value;
  const suffix = includeSeconds ? `:${get('second')}` : '';
  return `${get('year')}-${get('month')}-${get('day')}T${get('hour')}:${get('minute')}${suffix}`;
}

function dateLabel(value) {
  return localInput(value).replace('T', ' ');
}

function canBook(studentId, instrumentId) {
  return permissions.some(row => row.student_id === studentId && row.instrument_id === instrumentId);
}

function authLayout(heading, content) {
  return `<section class="auth-layout" aria-labelledby="auth-heading">
    <div class="auth-brand-panel">
      <img class="auth-group-image" src="./assets/li-group.jpg" alt="Li Group 李剑锋课题组" width="684" height="307">
    </div>
    <div class="auth-content">
      <img class="auth-university-image" src="./assets/xiamen-university.jpg" alt="厦门大学 Xiamen University" width="757" height="329">
      <h1 id="auth-heading" tabindex="-1">${heading}</h1>
      ${content}
    </div>
  </section>`;
}

function loginForm() {
  const signup = authView === 'signup';
  const reset = authView === 'reset';
  const heading = signup ? '学生注册' : reset ? '找回密码' : '登录仪器预约系统';
  const submit = signup ? '注册' : reset ? '发送重置邮件' : '登录';
  account.innerHTML = '';
  app.innerHTML = authLayout(heading, `
    ${signup ? '<p class="auth-description">老师核对身份后会为你开通指定仪器的预约权限。预约后，你的姓名、联系电话和隶属小组会显示在预约日历上，所有已登录的学生和管理员都可以查看。</p>' : ''}
    <form data-form="${authView}">
      <div class="fields">
        <label>邮箱 *<input name="email" type="email" autocomplete="email" required></label>
        ${reset ? '' : `<label>密码 *<input name="password" type="password" autocomplete="${signup ? 'new-password' : 'current-password'}" ${signup ? 'minlength="8"' : ''} required></label>`}
        ${signup ? studentFields.map(definition => field(definition)).join('') : ''}
      </div>
      <button class="primary auth-submit">${submit}</button>
      <p class="form-error" role="alert" hidden></p>
      <div class="auth-links">
        ${authView !== 'login' ? button('返回登录', 'login') : button('学生注册', 'signup') + button('忘记密码', 'reset')}
      </div>
    </form>`);
}

function passwordForm() {
  account.innerHTML = button('退出', 'logout');
  app.innerHTML = authLayout('设置新密码', `
    <form data-form="password">
      <div class="fields"><label>新密码 *<input name="password" required type="password" minlength="8" autocomplete="new-password"></label></div>
      <button class="primary auth-submit">保存密码</button>
      <p class="form-error" role="alert" hidden></p>
    </form>`);
}

function facts(items) {
  return `<dl>${items.filter(([, value]) => value).map(([label, value]) =>
    `<dt>${label}</dt><dd>${escape(value)}</dd>`).join('')}</dl>`;
}

const directoryColumns = [
  ['number', '序号'], ['name', '仪器名称'], ['model', '规格型号'], ['location', '存放地点'],
  ['group_name', '隶属小组'], ['manager', '管理员'], ['phone', '联系电话'],
  ['status', '当前状态'], ['notes', '其他备注'],
];
const directoryCollator = new Intl.Collator('zh-Hans-CN-u-co-pinyin', { numeric: true, sensitivity: 'base' });
let directorySort = { key: 'number', ascending: true };

function instrumentTable() {
  const active = activeInstruments();
  if (!active.length) return '<p class="panel">暂无仪器。</p>';
  const { key, ascending } = directorySort;
  const rows = active.map((item, index) => ({ item, number: index + 1 }));
  if (key === 'number') {
    if (!ascending) rows.reverse();
  } else {
    const value = row => key === 'status' ? labelStatus[row.item.status] : row.item[key];
    rows.sort((left, right) => {
      const a = value(left);
      const b = value(right);
      if (!a || !b) return Number(!a) - Number(!b) || left.number - right.number;
      const order = directoryCollator.compare(a, b);
      return (ascending ? order : -order) || left.number - right.number;
    });
  }
  const headings = directoryColumns.map(([column, label]) => {
    const current = column === key;
    const indicator = current ? (ascending ? '↑' : '↓') : '↕';
    const sort = current ? ` aria-sort="${ascending ? 'ascending' : 'descending'}"` : '';
    return `<th scope="col"${sort}><button type="button" data-action="sort-instruments" data-id="${column}">
      ${label} <span aria-hidden="true">${indicator}</span>
    </button></th>`;
  }).join('');
  const body = rows.map(({ item, number }) => {
    const allowed = canBook(profile.id, item.id);
    const available = item.status === 'available';
    const actions = admin()
      ? button('编辑', 'instrument', item.id) + button('删除', 'archive', item.id, 'danger')
      : (available && allowed ? button('预约', 'new-booking', item.id, 'primary')
        : `<small>${allowed ? '当前不可预约' : '未获预约权限'}</small>`);
    const cells = directoryColumns.map(([column]) => {
      if (column === 'number') return `<td>${number}</td>`;
      if (column === 'name') return `<th scope="row">${escape(item.name)}</th>`;
      if (column === 'status') return `<td><span class="pill ${available ? '' : 'muted'}">${labelStatus[item.status]}</span></td>`;
      return `<td${column === 'notes' ? ' class="directory-notes"' : ''}>${escape(item[column] || '—')}</td>`;
    }).join('');
    return `<tr>${cells}<td><div class="directory-actions">${actions}${button('日程', 'schedule', item.id)}</div></td></tr>`;
  }).join('');
  return `<div class="directory-scroll" tabindex="0" role="region" aria-label="仪器详细列表">
    <table class="instrument-table" aria-label="仪器详细列表">
      <thead><tr>${headings}<th scope="col">操作</th></tr></thead>
      <tbody>${body}</tbody>
    </table>
  </div>`;
}

function instrumentView() {
  return `${admin() ? `<div class="actions">${button('录入仪器', 'instrument', '', 'primary')}</div>` : ''}
    <div id="instrument-directory">${instrumentTable()}</div>`;
}

function sortInstruments(key) {
  const directory = document.querySelector('#instrument-directory');
  const left = directory.querySelector('.directory-scroll').scrollLeft;
  directorySort = { key, ascending: key !== directorySort.key || !directorySort.ascending };
  directory.innerHTML = instrumentTable();
  directory.querySelector('.directory-scroll').scrollLeft = left;
  directory.querySelector(`[data-id="${key}"]`).focus({ preventScroll: true });
}

function bookingView() {
  const now = Date.now();
  const selected = bookings.filter(item => {
    if (filter === 'cancelled') return Boolean(item.cancelled_at);
    if (filter === 'past') return !item.cancelled_at && Date.parse(item.ends_at) <= now;
    return !item.cancelled_at && Date.parse(item.ends_at) > now;
  });
  const rows = selected.map(item => {
    const machine = instruments.find(row => row.id === item.instrument_id);
    const student = students.find(row => row.id === item.student_id);
    const canChange = !item.cancelled_at && (admin() || Date.parse(item.starts_at) > now);
    return `<article class="card list-row">
      <div><h3>${escape(machine?.name || '已删除的仪器')}${machine?.archived_at ? '（已下架）' : ''}</h3>
      ${admin() ? `<p>${escape(student ? `${student.full_name} · ${student.student_number}` : '已删除的学生')}</p>` : ''}
      <p class="subtle">${dateLabel(item.starts_at)} 至 ${dateLabel(item.ends_at)}</p></div>
      ${canChange ? `<div class="actions">
        ${item.student_id ? button('修改', 'edit-booking', item.id) : ''}
        ${button('取消预约', 'cancel-booking', item.id, 'danger')}
      </div>` : ''}
    </article>`;
  }).join('');
  return `<div class="section-head">
    <h2>${admin() ? '学生预约' : '我的预约'}</h2>
    <label>查看<select id="filter">${options([['upcoming', '待开始 / 进行中'], ['past', '已结束'], ['cancelled', '已取消']], filter)}</select></label>
  </div><div class="stack">${rows || '<p class="panel">暂无预约。</p>'}</div>`;
}

function studentView() {
  const rows = students.map(student => {
    const granted = activeInstruments().filter(item => canBook(student.id, item.id));
    return `<article class="card">
      <h2>${escape(student.full_name)}</h2>
      ${facts([['学号', student.student_number], ['小组', student.group_name], ['主导师', student.supervisor],
        ['副导师', student.co_supervisor], ['职称 / 身份', student.position], ['电话', student.phone],
        ['已授权仪器', granted.map(item => item.name).join('、') || '暂无']])}
      <div class="actions">${button('管理预约权限', 'permission', student.id)}
        ${button('删除学生', 'delete-student', student.id, 'danger')}</div>
    </article>`;
  }).join('');
  return rows ? `<div class="grid">${rows}</div>` : '<p class="panel">暂无注册学生。</p>';
}

function dashboard() {
  account.innerHTML = `<span>${escape(profile.full_name)} · ${admin() ? '管理员' : '学生'}</span>${button('退出', 'logout')}`;
  const tabs = [['instruments', admin() ? '仪器管理' : '仪器目录'], ['bookings', admin() ? '预约管理' : '我的预约']];
  if (admin()) tabs.push(['students', '学生与权限']);
  const links = tabs.map(([id, label]) => `<button type="button" data-action="tab" data-id="${id}" ${tab === id ? 'aria-current="page"' : ''}>${label}</button>`).join('');
  const body = tab === 'instruments' ? instrumentView() : tab === 'bookings' ? bookingView() : studentView();
  app.innerHTML = `<h1>${tabs.find(([id]) => id === tab)[1]}</h1>
    <p class="subtle">预约时间按实验室时区显示（${escape(zone)}）。</p>
    <nav class="tabs" aria-label="预约系统">${links}${button('刷新', 'refresh')}</nav>
    <div id="editor"></div><section aria-label="当前列表">${body}</section>`;
  renderEditor();
}

function bookingInstrumentDetails(item) {
  return [
    ['规格型号', item.model], ['存放地点', item.location], ['隶属小组', item.group_name],
    ['管理员', item.manager], ['联系电话', item.phone],
  ].map(([label, value]) => [label, value || '未填写']);
}

function renderEditor(focus = false) {
  const container = document.querySelector('#editor');
  if (!container) return;
  if (!editor) {
    container.innerHTML = '';
    return;
  }

  let title;
  let content;
  if (editor.kind === 'instrument') {
    title = editor.id ? '编辑仪器' : '录入仪器';
    const item = instruments.find(row => row.id === editor.id) || {};
    content = instrumentFields.map(definition => field(definition, item[definition[0]])).join('');
  } else if (editor.kind === 'permission') {
    const student = students.find(row => row.id === editor.id);
    title = `预约权限 · ${escape(student.full_name)}`;
    content = `<label>仪器<select name="instrument" required>
      ${options([['', '请选择'], ...activeInstruments().map(item => [
        item.id, `${item.name}（${canBook(student.id, item.id) ? '已开通' : '未开通'}）`,
      ])], '')}</select></label>
      <label>操作<select name="allow" required>${options([['', '请选择'], ['yes', '开通'], ['no', '撤销']], '')}</select></label>`;
  } else {
    const editing = editor.kind === 'booking';
    const booking = editor.id && bookings.find(row => row.id === editor.id);
    const selected = editor.instrument || booking?.instrument_id || '';
    const ownerId = booking?.student_id || profile.id;
    const machines = activeInstruments().filter(item => item.status === 'available' && canBook(ownerId, item.id));
    title = booking ? '修改预约' : '预约仪器';
    if (editing) {
      content = `<label class="full">仪器 *<select name="instrument" required>
        ${options([['', '请选择仪器'], ...machines.map(item => {
          const details = bookingInstrumentDetails(item).map(([label, value]) => `${label}：${value}`);
          return [item.id, [item.name, ...details].join(' ｜ ')];
        })], selected)}
      </select></label>
      <div class="full-field" data-instrument-details hidden></div>
      ${calendarMarkup(true)}
      <fieldset class="booking-times full-field">
        <legend>确认预约时间</legend>
        <div class="booking-time-fields">
          <label>开始时间 *<input name="start" type="datetime-local" min="1900-01-01T00:00" max="9998-12-31T23:59" required value="${booking ? localInput(booking.starts_at) : ''}"></label>
          <label>结束时间 *<input name="end" type="datetime-local" min="1900-01-01T00:00" max="9998-12-31T23:59" required value="${booking ? localInput(booking.ends_at) : ''}"></label>
        </div>
        <p class="subtle" data-selection role="status">可点选上方时段，也可直接输入时间。</p>
      </fieldset>`;
    } else {
      title = '查看日程';
      content = calendarMarkup(false);
    }
  }
  const submitLabel = { booking: editor.id ? '保存修改' : '确认预约', instrument: '保存', permission: '保存' };
  container.innerHTML = `<section class="panel edit"><h2 tabindex="-1">${title}</h2>
    <form data-form="${editor.kind}">
      <div class="fields">${content}</div>
      <div class="actions">${editor.kind === 'schedule' ? '' : `<button class="primary">${submitLabel[editor.kind]}</button>`}
        ${button('关闭', 'close-editor')}</div>
      <p class="form-error" role="alert" hidden></p>
    </form></section>`;
  if (focus) container.querySelector('h2').focus();
  const form = container.querySelector('form');
  if (['schedule', 'booking'].includes(editor.kind)) {
    const original = editor.id && editor.kind === 'booking' ? bookings.find(row => row.id === editor.id) : null;
    initializeCalendar(form, editor.instrument, original);
  }
}

function calendarMarkup(editable) {
  return `<section class="booking-calendar full-field" aria-labelledby="calendar-instrument-name">
    <div class="calendar-toolbar">
      <div><h3 id="calendar-instrument-name"></h3><p class="calendar-week-label" data-week-label></p></div>
      <div class="calendar-navigation">
        <button type="button" data-calendar="previous">上周</button>
        <button type="button" data-calendar="today">今天</button>
        <button type="button" data-calendar="next">下周</button>
        <input name="calendar_date" type="date" min="1900-01-01" max="9998-12-31" aria-label="跳到指定日期">
      </div>
    </div>
    <div class="calendar-days" data-week-days role="group" aria-label="选择日期"></div>
    <div class="calendar-detail">
      <div class="hour-heading">
        <h3 data-day-heading></h3>
        <div class="calendar-navigation">
          ${editable ? '<button type="button" data-calendar="clear">清除所选</button>' : ''}
          <button type="button" data-calendar="reload">刷新</button>
        </div>
      </div>
      ${editable ? '<p class="hour-help">点一个空白格选 1 小时，可再点另一格或拖选连续时段。</p>' : ''}
      <p class="hour-message" data-hour-message role="status" hidden></p>
      <div class="hour-grid" data-hours role="group" aria-label="全天 24 小时时段"></div>
    </div>
  </section>`;
}

const calendars = new WeakMap();
const weekNames = ['周一', '周二', '周三', '周四', '周五', '周六', '周日'];
const hoursOfDay = Array.from({ length: 24 }, (_, hour) => hour);
let hourDrag = null;

function shiftDay(day, offset) {
  const date = new Date(day + 'T00:00:00Z');
  date.setUTCDate(date.getUTCDate() + offset);
  return date.toISOString().slice(0, 10);
}

function firstDayOfWeek(day) {
  const offset = (new Date(day + 'T00:00:00Z').getUTCDay() + 6) % 7;
  return shiftDay(day, -offset);
}

function hourLabel(hour) {
  return String(hour).padStart(2, '0') + ':00';
}

function hourBoundary(day, hour) {
  return hour === 24 ? `${shiftDay(day, 1)}T00:00` : `${day}T${hourLabel(hour)}`;
}

function initializeCalendar(form, instrument, original) {
  const day = form.elements.start?.value.slice(0, 10) || localInput(Date.now()).slice(0, 10);
  calendars.set(form, { day, instrument, original, week: null, anchor: null, slots: [], suppressClick: false });
  loadCalendar(form);
  renderSelection(form);
}

async function loadCalendar(form, force = false) {
  const state = calendars.get(form);
  const instrument = form.elements.instrument?.value ?? state.instrument;
  if (state.week?.instrument !== instrument) {
    const item = instruments.find(row => row.id === instrument);
    form.querySelector('#calendar-instrument-name').textContent = item?.name || '请选择仪器';
    const details = form.querySelector('[data-instrument-details]');
    if (details) {
      details.hidden = !item;
      details.innerHTML = item ? facts(bookingInstrumentDetails(item)) : '';
    }
  }
  const first = firstDayOfWeek(state.day);
  if (!force && state.week?.instrument === instrument && state.week.first === first) {
    renderCalendar(form);
    return;
  }
  const week = { instrument, first, days: weekNames.map((_, index) => shiftDay(first, index)), times: null, error: '' };
  state.week = week;
  state.anchor = null;
  renderCalendar(form);
  if (!instrument) return;

  try {
    const rows = await rpc('lab_calendar_week', { p_instrument: instrument, p_week_start: first });
    week.times = rows.map(row => {
      const original = state.original;
      const isOriginal = original?.instrument_id === instrument &&
        Date.parse(original.starts_at) === Date.parse(row.starts_at) &&
        Date.parse(original.ends_at) === Date.parse(row.ends_at);
      return { start: localInput(row.starts_at, true), end: localInput(row.ends_at, true), isOriginal, contact: row.contact };
    });
  } catch (error) {
    week.error = error.code === 'PGRST202' || error.code === '42883'
      ? '日历查询尚未启用，请联系管理员运行日历更新脚本。' : readableError(error);
  }
  if (form.isConnected && state.week === week) renderCalendar(form);
}

function updateHourMessage(form, message = '', error = false) {
  const status = form.querySelector('[data-hour-message]');
  status.hidden = !message;
  status.textContent = message;
  status.classList.toggle('error', error);
}

function renderCalendar(form) {
  const { day, week } = calendars.get(form);
  const today = localInput(Date.now()).slice(0, 10);
  const dayButtons = form.querySelector('[data-week-days]');
  const focusedDay = dayButtons.contains(document.activeElement) ? document.activeElement.dataset.day : '';
  form.elements.calendar_date.value = day;
  form.querySelector('[data-week-label]').textContent = `${week.first} 至 ${week.days[6]}`;
  dayButtons.innerHTML = week.days.map((date, index) => {
    const count = week.times?.filter(time => time.end > hourBoundary(date, 0) + ':00' && time.start < hourBoundary(date, 24) + ':00').length;
    const status = !week.instrument ? '—' : week.error ? '未读取' :
      count === undefined ? '读取中' : count ? `${count} 段占用` : '无占用';
    return `<button type="button" class="calendar-day" data-calendar="day" data-day="${date}"
      aria-pressed="${date === day}" ${date === today ? 'aria-current="date"' : ''}>
      <span class="calendar-day-name">${weekNames[index]}${date === today ? ' · 今天' : ''}</span>
      <strong>${date.slice(5).replace('-', '/')}</strong><small>${status}</small>
    </button>`;
  }).join('');
  if (focusedDay) dayButtons.querySelector(`[data-day="${focusedDay}"]`)?.focus({ preventScroll: true });
  form.querySelector('[data-day-heading]').textContent = `${day.slice(5).replace('-', '月')}日 · 全天时段`;
  const message = !week.instrument ? '请选择仪器。' : week.error ||
    (!week.times ? '正在读取时段…' : '');
  updateHourMessage(form, message, Boolean(week.error));
  renderHours(form);
}

function contactMarkup(time, slot) {
  const displayTime = value => value.endsWith(':00') ? value.slice(11, 16) : value.slice(11);
  const from = time.start > slot.start + ':00' ? displayTime(time.start) : hourLabel(slot.hour);
  const to = time.end < slot.end + ':00' ? displayTime(time.end) : hourLabel(slot.hour + 1);
  const details = time.contact;
  return `<span class="hour-reservation">
    <span class="hour-reservation-time">${from}–${to}${time.isOriginal ? ' · 原预约' : ''}</span>
    ${details ? `<strong class="hour-name">${escape(details.name)}</strong>
      <span class="hour-contact">电话 ${escape(details.phone)}</span>
      <span class="hour-group">小组 ${escape(details.group)}</span>`
      : '<span>已预约</span>'}
  </span>`;
}

function renderHours(form) {
  const state = calendars.get(form);
  const { day, week } = state;
  const grid = form.querySelector('[data-hours]');
  const focused = grid.contains(document.activeElement) ? document.activeElement.dataset.hour : undefined;
  const now = localInput(Date.now());
  const editable = form.dataset.form === 'booking';
  const startInput = form.elements.start?.value;
  const endInput = form.elements.end?.value;
  state.slots = hoursOfDay.map(hour => {
    const start = hourBoundary(day, hour);
    const end = hourBoundary(day, hour + 1);
    const reservations = week.times?.filter(time => time.start < end + ':00' && time.end > start + ':00') || [];
    const selectable = editable && Boolean(week.times) && start > now && reservations.every(time => time.isOriginal);
    const selected = selectable && start >= startInput && end <= endInput;
    return { hour, start, end, reservations, selectable, selected };
  });
  grid.innerHTML = state.slots.map(slot => {
    const range = `${hourLabel(slot.hour)}–${hourLabel(slot.hour + 1)}`;
    const busy = slot.reservations.length > 0;
    const type = busy ? 'hour-booked' : slot.start <= now || !week.times ? 'hour-inactive' : 'hour-open';
    const className = `hour-cell ${type}`;
    const rangeMarkup = `<span class="hour-range">${range}</span>`;
    const reservations = slot.reservations.map(time => contactMarkup(time, slot)).join('');
    if (slot.selectable) return `<button type="button" class="${className}" data-calendar="hour" data-hour="${slot.hour}"
      aria-pressed="${slot.selected}" ${busy ? '' : `aria-label="${range}，可预约"`}>${rangeMarkup}${reservations}</button>`;
    return `<div class="${className}" data-hour="${slot.hour}">${rangeMarkup}${reservations}</div>`;
  }).join('');
  if (focused !== undefined) grid.querySelector(`button[data-hour="${focused}"]`)?.focus({ preventScroll: true });
}

function renderSelection(form) {
  const summary = form.querySelector('[data-selection]');
  if (!summary) return;
  const start = form.elements.start.value;
  const end = form.elements.end.value;
  if (!start || !end) {
    summary.textContent = '可点选上方时段，也可直接输入时间。';
    return;
  }
  summary.textContent = end > start
    ? `已选 ${start.replace('T', ' ')} 至 ${end.replace('T', ' ')}`
    : '结束时间须晚于开始时间。';
}

function hourRange(state, from, to) {
  return state.slots.slice(Math.min(from, to), Math.max(from, to) + 1);
}

function selectHourRange(form, from, to) {
  const state = calendars.get(form);
  const range = hourRange(state, from, to);
  if (!range.length || range.some(slot => !slot.selectable)) {
    updateHourMessage(form, '所选区域包含已占用或已过的时段，请选一段连续的空白格。', true);
    return false;
  }
  form.elements.start.value = range[0].start;
  form.elements.end.value = range.at(-1).end;
  form.querySelector('.form-error').hidden = true;
  updateHourMessage(form);
  renderSelection(form);
  renderHours(form);
  return true;
}

app.addEventListener('click', event => {
  const target = event.target.closest('button[data-calendar]');
  if (!target || pendingAction) return;
  const { calendar, day, hour } = target.dataset;
  const form = target.form;
  const state = calendars.get(form);

  if (calendar === 'hour') {
    if (state.suppressClick) return;
    const current = Number(hour);
    const anchor = state.anchor;
    if (selectHourRange(form, anchor ?? current, current)) state.anchor = anchor === null ? current : null;
    return;
  }
  if (calendar === 'clear') {
    state.anchor = null;
    form.elements.start.value = '';
    form.elements.end.value = '';
    updateHourMessage(form);
    renderSelection(form);
    renderHours(form);
    return;
  }
  state.anchor = null;
  if (calendar === 'today') state.day = localInput(Date.now()).slice(0, 10);
  if (calendar === 'day') state.day = day;
  if (calendar === 'previous' || calendar === 'next') {
    state.day = shiftDay(state.day, calendar === 'previous' ? -7 : 7);
  }
  loadCalendar(form, calendar === 'reload');
});

app.addEventListener('pointerdown', event => {
  const target = event.target.closest('button[data-calendar="hour"]');
  if (!target || pendingAction || event.button !== 0 || event.pointerType === 'touch') return;
  const hour = Number(target.dataset.hour);
  hourDrag = { id: event.pointerId, form: target.form, start: hour, end: hour, moved: false };
});

document.addEventListener('pointermove', event => {
  if (!hourDrag || hourDrag.id !== event.pointerId || !hourDrag.form.isConnected) return;
  const cell = document.elementFromPoint(event.clientX, event.clientY)?.closest('[data-hour]');
  if (!cell || !hourDrag.form.contains(cell)) return;
  const end = Number(cell.dataset.hour);
  if (end === hourDrag.end) return;
  hourDrag.end = end;
  hourDrag.moved = true;
  const state = calendars.get(hourDrag.form);
  const range = hourRange(state, hourDrag.start, end);
  const valid = range.every(slot => slot.selectable);
  for (const node of hourDrag.form.querySelectorAll('[data-hour]')) {
    const active = range.some(slot => slot.hour === Number(node.dataset.hour));
    node.classList.toggle('hour-preview', active && valid);
    node.classList.toggle('hour-invalid', active && !valid);
  }
});

function finishHourDrag(event) {
  if (!hourDrag || hourDrag.id !== event.pointerId) return;
  const drag = hourDrag;
  hourDrag = null;
  if (!drag.moved || !drag.form.isConnected) return;
  const state = calendars.get(drag.form);
  for (const node of drag.form.querySelectorAll('.hour-preview, .hour-invalid')) {
    node.classList.remove('hour-preview', 'hour-invalid');
  }
  if (event.type === 'pointercancel') return;
  state.suppressClick = true;
  if (selectHourRange(drag.form, drag.start, drag.end)) state.anchor = null;
  setTimeout(() => { state.suppressClick = false; }, 0);
}

document.addEventListener('pointerup', finishHourDrag);
document.addEventListener('pointercancel', finishHourDrag);

async function refresh() {
  const version = ++dataGeneration;
  const [machines, reservations, grants, people, timezone] = await Promise.all([
    list('instruments'), list('bookings'), list('instrument_permissions'), admin() ? list('profiles') : [],
    rpc('lab_timezone'),
  ]);
  if (version !== dataGeneration || !profile || recovery) return;
  instruments = machines.sort((left, right) => directoryCollator.compare(left.name, right.name) || left.id.localeCompare(right.id));
  bookings = reservations.sort((left, right) => Date.parse(right.starts_at) - Date.parse(left.starts_at));
  permissions = grants;
  students = people.filter(item => item.role === 'student').sort((left, right) => left.student_number.localeCompare(right.student_number));
  zone = timezone;
  dashboard();
}

async function afterSave(message) {
  editor = null;
  renderEditor();
  try {
    await refresh();
    display(message);
  } catch (error) {
    display(`${message}列表刷新失败。请点击刷新。 ${readableError(error)}`, true);
  }
}

async function renderSession(session, event) {
  if (event === 'TOKEN_REFRESHED' || (event === 'SIGNED_IN' && session?.user.id === userId)) return;
  const version = ++authGeneration;
  ++dataGeneration;
  userId = session?.user.id;
  profile = null;
  editor = null;
  tab = 'instruments';
  filter = 'upcoming';
  if (event === 'PASSWORD_RECOVERY') recovery = true;
  if (!userId) {
    recovery = false;
    loginForm();
    return;
  }
  if (recovery) {
    passwordForm();
    return;
  }

  account.innerHTML = button('退出', 'logout');
  app.innerHTML = '<p>正在读取账号和仪器资料…</p>';
  try {
    const row = checked(await client.from('profiles').select('id, role, full_name').eq('id', userId).maybeSingle());
    if (version !== authGeneration) return;
    profile = row;
    if (!profile) {
      app.innerHTML = '<section class="panel"><h1>账号暂无网站访问权限</h1><p>请联系课题组管理员。</p></section>';
      return;
    }
    await refresh();
  } catch (error) {
    if (version !== authGeneration) return;
    display(readableError(error), true);
    app.innerHTML = '<p>读取失败，请刷新页面重试。</p>';
  }
}

function confirmation(action, id) {
  const messages = {
    'archive': ['删除这台仪器？', '仪器将下架，尚未开始的预约会取消。历史记录会保留。'],
    'delete-student': ['永久删除这名学生？', '登录账号和注册资料会删除，尚未开始的预约会取消。现有预约记录去掉账号关联后保留。'],
    'cancel-booking': ['取消这条预约？', '取消后，这个时段会重新开放。'],
  };
  const [title, message] = messages[action];
  const dialog = document.createElement('dialog');
  dialog.setAttribute('aria-label', title);
  dialog.innerHTML = `<h2>${title}</h2><p>${message}</p>
    <div class="actions"><button type="button" data-close autofocus>返回</button>
    ${button('确认', action + '!confirm', id, 'danger')}</div><p class="error" role="alert" hidden></p>`;
  dialog.querySelector('[data-close]').addEventListener('click', () => dialog.close());
  dialog.addEventListener('close', () => dialog.remove());
  document.body.append(dialog);
  dialog.showModal();
}

document.addEventListener('click', async event => {
  const target = event.target.closest('button[data-action]');
  if (!target || pendingAction) return;
  const { action, id } = target.dataset;
  display('');
  if (['login', 'signup', 'reset'].includes(action)) {
    authView = action;
    loginForm();
    document.querySelector('#auth-heading').focus();
    return;
  }
  if (['archive', 'delete-student', 'cancel-booking'].includes(action)) {
    confirmation(action, id);
    return;
  }
  if (action === 'sort-instruments') {
    sortInstruments(id);
    return;
  }
  if (action === 'tab') {
    tab = id;
    editor = null;
    dashboard();
    return;
  }
  if (action === 'close-editor') {
    editor = null;
    renderEditor();
    return;
  }
  if (['instrument', 'permission', 'new-booking', 'edit-booking', 'schedule'].includes(action)) {
    const isNewBooking = action === 'new-booking';
    editor = {
      kind: isNewBooking || action === 'edit-booking' ? 'booking' : action,
      id: isNewBooking ? '' : id,
      instrument: isNewBooking || action === 'schedule' ? id : '',
    };
    renderEditor(true);
    return;
  }

  const dialog = target.closest('dialog');
  pendingAction = target;
  target.disabled = true;
  try {
    if (action === 'logout') {
      authView = 'login';
      checked(await client.auth.signOut({ scope: 'local' }));
    } else if (action === 'refresh') {
      editor = null;
      await refresh();
    } else {
      const calls = {
        'archive!confirm': ['lab_archive_instrument', { p_instrument: id }, '仪器已删除。'],
        'delete-student!confirm': ['lab_delete_student', { p_student: id }, '学生账号已删除。'],
        'cancel-booking!confirm': ['lab_cancel_booking', { p_booking: id }, '预约已取消。'],
      };
      const [method, args, message] = calls[action];
      await rpc(method, args);
      dialog.close();
      await afterSave(message);
    }
  } catch (error) {
    if (dialog?.open) {
      const failure = dialog.querySelector('.error');
      failure.textContent = readableError(error);
      failure.hidden = false;
    } else display(readableError(error), true);
  } finally {
    target.disabled = false;
    pendingAction = null;
  }
});

app.addEventListener('change', event => {
  if (event.target.id === 'filter') {
    filter = event.target.value;
    editor = null;
    dashboard();
    return;
  }
  const input = event.target;
  const form = input.form;
  const calendar = calendars.get(form);
  if (!calendar) return;
  calendar.anchor = null;
  if (input.name === 'calendar_date' && input.value && input.validity.valid) calendar.day = input.value;
  if (input.name === 'start' && input.value && input.validity.valid) calendar.day = input.value.slice(0, 10);
  loadCalendar(form);
  renderSelection(form);
});

app.addEventListener('submit', async event => {
  event.preventDefault();
  if (pendingAction) return;
  const form = event.target;
  const kind = form.dataset.form;
  if (kind === 'schedule') return;
  const submit = form.querySelector('button.primary');
  const errorBox = form.querySelector('.form-error');
  const values = Object.fromEntries(new FormData(form));
  errorBox.hidden = true;
  display('');
  pendingAction = submit;
  submit.disabled = true;
  try {
    const redirect = new URL('./', location.href).href;
    if (kind === 'login') {
      checked(await client.auth.signInWithPassword({ email: values.email, password: values.password }));
    } else if (kind === 'signup') {
      const { email, password, ...details } = values;
      for (const [key, , required] of studentFields) {
        details[key] = details[key].trim();
        if (required && !details[key]) throw new Error('请完整填写必填项。');
      }
      const data = checked(await client.auth.signUp({ email, password, options: { data: details, emailRedirectTo: redirect } }));
      if (!data.session) {
        authView = 'login';
        loginForm();
        display('请检查邮箱，并按确认邮件中的链接完成注册。');
      } else display('注册成功，请联系老师开通仪器权限。');
    } else if (kind === 'reset') {
      checked(await client.auth.resetPasswordForEmail(values.email, { redirectTo: redirect }));
      display('如果该邮箱已注册，请查收重置邮件。');
    } else if (kind === 'password') {
      const { user } = checked(await client.auth.updateUser({ password: values.password }));
      recovery = false;
      await renderSession({ user }, 'PASSWORD_UPDATED');
      display('密码已更新。');
    } else {
      if (kind === 'instrument') {
        for (const [key, , required] of instrumentFields) {
          values[key] = values[key].trim();
          if (required && !values[key]) throw new Error('请完整填写必填项。');
        }
        await rpc('lab_save_instrument', { p_instrument: editor.id || null, p_fields: values });
      } else if (kind === 'permission') {
        await rpc('lab_set_permission', { p_student: editor.id, p_instrument: values.instrument, p_allow: values.allow === 'yes' });
      } else {
        if (values.end <= values.start) throw new Error('结束时间须晚于开始时间。');
        await rpc('lab_save_booking', {
          p_booking: editor.id || null, p_instrument: values.instrument, p_start: values.start, p_end: values.end,
        });
        if (!editor.id) {
          tab = 'bookings';
          filter = 'upcoming';
        }
      }
      await afterSave({ instrument: '仪器已保存。', permission: '预约权限已更新。', booking: '预约已保存。' }[kind]);
    }
  } catch (error) {
    if (form.isConnected) {
      const message = readableError(error);
      errorBox.textContent = message;
      errorBox.hidden = false;
      if (kind === 'booking' && message.includes('已被占用')) loadCalendar(form, true);
    } else display(readableError(error), true);
  } finally {
    submit.disabled = false;
    pendingAction = null;
  }
});

function start() {
  app.removeAttribute('aria-busy');
  document.title = siteName;
  document.querySelector('#brand').textContent = siteName;
  if (!config?.projectUrl?.startsWith('https://') || config.projectUrl.includes('YOUR_PROJECT_REF')
    || !config?.publishableKey?.startsWith('sb_publishable_') || config.publishableKey.includes('REPLACE_ME')) {
    app.innerHTML = '<section class="panel auth"><h1>连接 Supabase</h1><p>按部署说明填写 config.js 中的 Project URL 和 Publishable key 后，刷新网页。</p></section>';
    return;
  }
  if (!window.supabase) {
    display('登录组件加载失败，请检查 GitHub 仓库是否上传了 vendor 文件夹。', true);
    return;
  }
  const linkParams = new URLSearchParams(location.hash.slice(1));
  if (linkParams.has('error')) display('验证或重置链接已失效，请重新申请。', true);
  try {
    client = window.supabase.createClient(config.projectUrl, config.publishableKey);
    client.auth.onAuthStateChange((event, session) => setTimeout(() => renderSession(session, event), 0));
  } catch {
    app.innerHTML = '<section class="panel auth"><h1>Supabase 配置有误</h1><p>请检查 config.js 中的项目 URL 和 Publishable key。</p></section>';
  }
}

start();
