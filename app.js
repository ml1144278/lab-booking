'use strict';

const app = document.querySelector('#app');
const account = document.querySelector('#account');
const notice = document.querySelector('#notice');
const config = window.LAB_CONFIG;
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

function localInput(value) {
  const parts = new Intl.DateTimeFormat('sv-SE', {
    timeZone: zone, year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  }).formatToParts(new Date(value));
  const get = type => parts.find(part => part.type === type).value;
  return `${get('year')}-${get('month')}-${get('day')}T${get('hour')}:${get('minute')}`;
}

function dateLabel(value) {
  return localInput(value).replace('T', ' ');
}

function canBook(studentId, instrumentId) {
  return permissions.some(row => row.student_id === studentId && row.instrument_id === instrumentId);
}

function loginForm() {
  const signup = authView === 'signup';
  const reset = authView === 'reset';
  const heading = signup ? '学生注册' : reset ? '找回密码' : '登录仪器预约系统';
  const submit = signup ? '注册' : reset ? '发送重置邮件' : '登录';
  account.innerHTML = '';
  app.innerHTML = `<section class="panel auth">
    <h1>${heading}</h1>
    ${signup ? '<p class="subtle">填写组内资料。老师核对身份后会为你开通指定仪器的预约权限。</p>' : ''}
    <form data-form="${authView}">
      <div class="fields">
        <label>邮箱 *<input name="email" type="email" autocomplete="email" required></label>
        ${reset ? '' : `<label>密码 *<input name="password" type="password" autocomplete="${signup ? 'new-password' : 'current-password'}" ${signup ? 'minlength="8"' : ''} required></label>`}
        ${signup ? studentFields.map(definition => field(definition)).join('') : ''}
      </div>
      <div class="actions">
        <button class="primary">${submit}</button>
        ${authView !== 'login' ? button('返回登录', 'login') : button('学生注册', 'signup') + button('忘记密码', 'reset')}
      </div>
      <p class="form-error" role="alert" hidden></p>
    </form>
  </section>`;
}

function passwordForm() {
  account.innerHTML = button('退出', 'logout');
  app.innerHTML = `<section class="panel auth">
    <h1>设置新密码</h1>
    <form data-form="password">
      <div class="fields"><label>新密码 *<input name="password" required type="password" minlength="8" autocomplete="new-password"></label></div>
      <button class="primary">保存密码</button>
      <p class="form-error" role="alert" hidden></p>
    </form>
  </section>`;
}

function facts(items) {
  return `<dl>${items.filter(([, value]) => value).map(([label, value]) =>
    `<dt>${label}</dt><dd>${escape(value)}</dd>`).join('')}</dl>`;
}

function instrumentView() {
  const cards = activeInstruments().map(item => {
    const allowed = canBook(profile.id, item.id);
    const state = item.status === 'available' ? '' : 'muted';
    return `<article class="card">
      <h2>${escape(item.name)}</h2><span class="pill ${state}">${labelStatus[item.status]}</span>
      ${facts([['型号', item.model], ['地点', item.location], ['小组', item.group_name],
        ['管理员', item.manager], ['联系电话', item.phone], ['备注', item.notes]])}
      <div class="actions">${admin()
        ? button('编辑仪器', 'instrument', item.id) + button('删除仪器', 'archive', item.id, 'danger')
        : item.status === 'available' && allowed
          ? button('选择时段并预约', 'new-booking', item.id, 'primary')
          : `<small>${allowed ? '当前无法预约' : '尚未获得预约权限'}</small>`}
        ${button('查看日程', 'schedule', item.id)}
      </div>
    </article>`;
  }).join('');
  return `${admin() ? `<div class="actions">${button('录入仪器', 'instrument', '', 'primary')}</div>` : ''}
    ${cards ? `<div class="grid">${cards}</div>` : '<p class="panel">暂无仪器。</p>'}`;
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
        ${options([['', '请选择仪器'], ...machines.map(item => [item.id, item.name])], selected)}
      </select></label>
      ${calendarMarkup(true)}
      <fieldset class="booking-times full-field">
        <legend>确认预约时间</legend>
        <div class="booking-time-fields">
          <label>开始时间 *<input name="start" type="datetime-local" required value="${booking ? localInput(booking.starts_at) : ''}"></label>
          <label>结束时间 *<input name="end" type="datetime-local" required value="${booking ? localInput(booking.ends_at) : ''}"></label>
        </div>
        <p class="subtle" data-selection role="status">可点选上方时段，也可直接输入时间。</p>
      </fieldset>`;
    } else {
      const machine = instruments.find(row => row.id === selected);
      title = `预约日程 · ${escape(machine.name)}`;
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
  return `<section class="booking-calendar full-field" aria-label="仪器预约日历">
    <div class="calendar-toolbar">
      <div><h3>仪器预约日历</h3><p class="calendar-week-label" data-week-label></p></div>
      <div class="calendar-navigation">
        <button type="button" data-calendar="previous">上周</button>
        <button type="button" data-calendar="today">今天</button>
        <button type="button" data-calendar="next">下周</button>
        <input name="calendar_date" type="date" aria-label="跳到指定日期">
      </div>
    </div>
    <div class="calendar-days" data-week-days role="group" aria-label="选择日期"></div>
    <div class="calendar-detail ${editable ? 'with-picker' : ''}">
      <section class="calendar-agenda">
        <div class="calendar-agenda-header">
          <h3 data-day-heading></h3>
          <button type="button" class="calendar-reload" data-calendar="reload">刷新</button>
        </div>
        <div data-agenda role="status"></div>
      </section>
      ${editable ? `<section class="calendar-picker">
        <div class="calendar-picker-header">
          <div><h3>快捷选时</h3><p class="subtle">08:00–22:00，可在下方手动填写其他时间。</p></div>
          <label>快捷时长<select name="duration">
            ${options([['30', '30 分钟'], ['60', '1 小时'], ['90', '1.5 小时'], ['120', '2 小时']], '60')}
          </select></label>
        </div>
        <div data-slots></div>
      </section>` : ''}
    </div>
  </section>`;
}

const calendars = new WeakMap();
const weekNames = ['周一', '周二', '周三', '周四', '周五', '周六', '周日'];

function shiftDay(day, offset) {
  const date = new Date(day + 'T00:00:00Z');
  date.setUTCDate(date.getUTCDate() + offset);
  return date.toISOString().slice(0, 10);
}

function firstDayOfWeek(day) {
  const offset = (new Date(day + 'T00:00:00Z').getUTCDay() + 6) % 7;
  return shiftDay(day, -offset);
}

function clock(minutes) {
  const hour = String(Math.floor(minutes / 60)).padStart(2, '0');
  const minute = String(minutes % 60).padStart(2, '0');
  return `${hour}:${minute}`;
}

function initializeCalendar(form, instrument, original) {
  const day = form.elements.start?.value.slice(0, 10) || localInput(Date.now()).slice(0, 10);
  calendars.set(form, { day, instrument, original, week: null });
  loadCalendar(form);
  renderSelection(form);
}

function loadCalendar(form, force = false) {
  const state = calendars.get(form);
  const instrument = form.elements.instrument?.value ?? state.instrument;
  const first = firstDayOfWeek(state.day);
  if (!force && state.week?.instrument === instrument && state.week.first === first) {
    renderCalendar(form);
    return;
  }
  const days = weekNames.map((_, index) => shiftDay(first, index));
  const week = { instrument, first, days, results: new Map() };
  state.week = week;
  renderCalendar(form);
  if (!instrument) return;

  Promise.all(days.map(async day => {
    try {
      const rows = await rpc('lab_busy_times', { p_instrument: instrument, p_day: day });
      week.results.set(day, {
        times: rows.sort((a, b) => Date.parse(a.starts_at) - Date.parse(b.starts_at)).map(row => {
          const original = state.original;
          const isOriginal = original?.instrument_id === instrument &&
            Date.parse(original.starts_at) === Date.parse(row.starts_at) &&
            Date.parse(original.ends_at) === Date.parse(row.ends_at);
          return { start: localInput(row.starts_at), end: localInput(row.ends_at), isOriginal };
        }),
      });
    } catch (error) {
      week.results.set(day, { error: readableError(error) });
    }
  })).then(() => {
    if (form.isConnected && state.week === week) renderCalendar(form);
  });
}

function renderCalendar(form) {
  const { day, week } = calendars.get(form);
  const today = localInput(Date.now()).slice(0, 10);
  const dayButtons = form.querySelector('[data-week-days]');
  const focusedDay = dayButtons.contains(document.activeElement) ? document.activeElement.dataset.day : '';
  form.elements.calendar_date.value = day;
  form.querySelector('[data-week-label]').textContent = `${week.first} 至 ${week.days[6]}`;
  dayButtons.innerHTML = week.days.map((date, index) => {
    const result = week.results.get(date);
    const status = !week.instrument ? '—' : result?.error ? '未读取' : result
      ? result.times.length ? `${result.times.length} 段占用` : '无占用' : '读取中';
    return `<button type="button" class="calendar-day" data-calendar="day" data-day="${date}"
      aria-pressed="${date === day}" ${date === today ? 'aria-current="date"' : ''}>
      <span class="calendar-day-name">${weekNames[index]}${date === today ? ' · 今天' : ''}</span>
      <strong>${date.slice(5).replace('-', '/')}</strong><small>${status}</small>
    </button>`;
  }).join('');
  if (focusedDay) dayButtons.querySelector(`[data-day="${focusedDay}"]`)?.focus({ preventScroll: true });

  form.querySelector('[data-day-heading]').textContent = `${day.slice(5).replace('-', '月')}日占用`;
  const result = week.results.get(day);
  const agenda = form.querySelector('[data-agenda]');
  if (!week.instrument || result?.error || !result) {
    agenda.innerHTML = `<p class="subtle">${!week.instrument ? '请先选择仪器。' :
      result?.error ? escape(result.error) : '正在读取本周占用…'}</p>`;
  } else {
    agenda.innerHTML = result.times.length ? `<ul class="calendar-busy-list">${result.times.map(time => {
      const start = time.start.slice(0, 10) < day ? '00:00' : time.start.slice(11);
      const end = time.end.slice(0, 10) > day ? '24:00' : time.end.slice(11);
      return `<li><span>${start}–${end}</span><small>${time.isOriginal ? '原预约' : '已占用'}</small></li>`;
    }).join('')}</ul>` : '<p class="subtle">当天暂无占用。</p>';
  }
  renderSlots(form);
}

function renderSlots(form) {
  const box = form.querySelector('[data-slots]');
  if (!box) return;
  const { day, week } = calendars.get(form);
  const result = week.results.get(day);
  const focusedSlot = box.contains(document.activeElement) ? document.activeElement.dataset.slot : '';
  const now = localInput(Date.now());
  if (!week.instrument || !result || result.error || day < now.slice(0, 10)) {
    const message = !week.instrument || !result ? '选择仪器并等待日程读取。' :
      result.error ? '点击刷新后可重新查看可用时段。' : '这一天已经过去。';
    box.innerHTML = `<p class="calendar-empty">${message}</p>`;
    return;
  }

  const duration = Number(form.elements.duration.value);
  const startInput = form.elements.start.value;
  const endInput = form.elements.end.value;
  const groups = [['上午', 8, 12], ['下午', 12, 18], ['晚上', 18, 22]];
  box.innerHTML = `<div class="slot-groups">${groups.map(([label, first, last]) => {
    const buttons = [];
    for (let minutes = first * 60; minutes < last * 60 && minutes + duration <= 22 * 60; minutes += 30) {
      const start = `${day}T${clock(minutes)}`;
      const end = `${day}T${clock(minutes + duration)}`;
      if (start <= now || result.times.some(time => !time.isOriginal && start < time.end && end > time.start)) continue;
      const selected = start === startInput && end === endInput;
      buttons.push(`<button type="button" data-calendar="slot" data-slot="${minutes}" aria-pressed="${selected}"
        aria-label="${clock(minutes)} 至 ${clock(minutes + duration)}">${clock(minutes)}</button>`);
    }
    return `<div class="slot-group"><h4>${label}</h4><div class="slot-buttons">
      ${buttons.join('') || '<small>无可选时段</small>'}
    </div></div>`;
  }).join('')}</div>`;
  if (focusedSlot) box.querySelector(`[data-slot="${focusedSlot}"]`)?.focus({ preventScroll: true });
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

app.addEventListener('click', event => {
  const target = event.target.closest('[data-calendar]');
  if (!target || pendingAction) return;
  const { calendar, day, slot } = target.dataset;
  const form = target.form;
  const state = calendars.get(form);

  if (calendar === 'slot') {
    const start = Number(slot);
    const end = start + Number(form.elements.duration.value);
    form.elements.start.value = `${state.day}T${clock(start)}`;
    form.elements.end.value = `${state.day}T${clock(end)}`;
    form.querySelector('.form-error').hidden = true;
    renderSelection(form);
    renderSlots(form);
    return;
  }
  if (calendar === 'today') state.day = localInput(Date.now()).slice(0, 10);
  if (calendar === 'day') state.day = day;
  if (calendar === 'previous' || calendar === 'next') {
    state.day = shiftDay(state.day, calendar === 'previous' ? -7 : 7);
  }
  loadCalendar(form, calendar === 'reload');
});

async function refresh() {
  const version = ++dataGeneration;
  const [machines, reservations, grants, people, timezone] = await Promise.all([
    list('instruments'), list('bookings'), list('instrument_permissions'), admin() ? list('profiles') : [],
    rpc('lab_timezone'),
  ]);
  if (version !== dataGeneration || !profile || recovery) return;
  instruments = machines.sort((left, right) => left.name.localeCompare(right.name, 'zh-CN'));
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
    return;
  }
  if (['archive', 'delete-student', 'cancel-booking'].includes(action)) {
    confirmation(action, id);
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
  if (input.name === 'duration') {
    renderSlots(form);
    return;
  }
  if (input.name === 'calendar_date' && /^\d{4}-\d{2}-\d{2}$/.test(input.value)) calendar.day = input.value;
  if (input.name === 'start' && input.value) calendar.day = input.value.slice(0, 10);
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
  const name = config?.siteName || '课题组仪器预约';
  document.title = name;
  document.querySelector('#brand').textContent = name;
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
