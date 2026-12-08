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
          ? button('预约', 'new-booking', item.id, 'primary')
          : `<small>${allowed ? '当前无法预约' : '尚未获得预约权限'}</small>`}
        ${button('查看占用', 'schedule', item.id)}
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
    title = editing ? (booking ? '修改预约' : '预约仪器') : '查看占用';
    if (editing) {
      content = `<label class="full">仪器 *<select name="instrument" required>
        ${options([['', '请选择仪器'], ...machines.map(item => [item.id, item.name])], selected)}
      </select></label>
      <label>开始时间 *<input name="start" type="datetime-local" required value="${booking ? localInput(booking.starts_at) : ''}"></label>
      <label>结束时间 *<input name="end" type="datetime-local" required value="${booking ? localInput(booking.ends_at) : ''}"></label>
      <div class="schedule full-field"><p>选择开始时间后可查看当天占用。</p></div>`;
    } else {
      const machine = instruments.find(row => row.id === selected);
      title = `占用时段 · ${escape(machine.name)}`;
      content = `<label>查看日期<input name="day" type="date" required value="${localInput(Date.now()).slice(0, 10)}"></label>
      <div class="schedule full-field"><p>正在读取…</p></div>`;
    }
  }
  container.innerHTML = `<section class="panel edit"><h2 tabindex="-1">${title}</h2>
    <form data-form="${editor.kind}">
      <div class="fields">${content}</div>
      <div class="actions">${editor.kind === 'schedule' ? '' : '<button class="primary">保存</button>'}
        ${button('关闭', 'close-editor')}</div>
      <p class="form-error" role="alert" hidden></p>
    </form></section>`;
  if (focus) container.querySelector('h2').focus();
  const form = container.querySelector('form');
  if (['schedule', 'booking'].includes(editor.kind)) updateSchedule(form);
}

const scheduleRequests = new WeakMap();
async function updateSchedule(form) {
  const box = form.querySelector('.schedule');
  const fields = new FormData(form);
  const id = editor.kind === 'schedule' ? editor.instrument : fields.get('instrument');
  const day = fields.get('day') || fields.get('start')?.slice(0, 10);
  const request = Symbol();
  scheduleRequests.set(form, request);
  if (!day || !id) {
    box.innerHTML = '<p>请选择仪器和日期查看占用。</p>';
    return;
  }
  box.innerHTML = '<p>正在读取占用时段…</p>';
  try {
    const rows = await rpc('lab_busy_times', { p_instrument: id, p_day: day });
    if (scheduleRequests.get(form) !== request) return;
    box.innerHTML = rows.length
      ? `<p>${escape(day)} 的占用时段</p><ul>${rows.map(row => `<li>${dateLabel(row.starts_at)} 至 ${dateLabel(row.ends_at)}</li>`).join('')}</ul>`
      : `<p>${escape(day)} 暂无占用。</p>`;
  } catch (error) {
    if (scheduleRequests.get(form) === request) box.textContent = readableError(error);
  }
}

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
  const form = event.target.form;
  if (form && ['schedule', 'booking'].includes(form.dataset.form)) updateSchedule(form);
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
        await rpc('lab_save_booking', {
          p_booking: editor.id || null, p_instrument: values.instrument, p_start: values.start, p_end: values.end,
        });
      }
      await afterSave({ instrument: '仪器已保存。', permission: '预约权限已更新。', booking: '预约已保存。' }[kind]);
    }
  } catch (error) {
    if (form.isConnected) {
      errorBox.textContent = readableError(error);
      errorBox.hidden = false;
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
