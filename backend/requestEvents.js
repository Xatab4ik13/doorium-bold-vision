// Получатели и содержимое уведомлений. Доставка выполняется отдельно в push.dispatch.
const { commentVisible } = require('./requestAccess');

const INSTALLER_SLOTS = ['installer_id', 'installer_2_id', 'installer_3_id', 'installer_4_id'];

const EVENTS = [
  'measurement_assigned', 'installation_assigned', 'reclamation_assigned', 'executor_removed',
  'date_assigned', 'date_changed', 'request_cancelled', 'comment_created',
  // события для менеджеров, администраторов и партнёров
  'request_created', 'measurement_to_installation', 'work_done', 'status_changed', 'user_registered', 'partner_form', 'bridge_sent', 'test',
];

const id = (v) => (v === null || v === undefined || v === '' ? null : String(v));
const installersOf = (r) => INSTALLER_SLOTS.map((k) => id(r[k])).filter(Boolean);
const executorsOf = (r) => [...new Set([id(r.measurer_id), ...installersOf(r)].filter(Boolean))];
const time = (v) => { if (!v) return null; const t = new Date(v).getTime(); return Number.isNaN(t) ? null : t; };

function formatDate(v) {
  const t = time(v);
  if (t === null) return 'не назначена';
  return new Date(t).toLocaleDateString('ru-RU', { timeZone: 'Europe/Moscow' });
}

// before/after — строки заявки до и после сохранения, actorRole — роль того, кто сохранил
function requestUpdateEvents(before, after, actorRole, labels = {}) {
  const statusLabels = labels.status || {};
  const typeLabels = labels.type || {};
  const out = [];
  const seen = new Set(); // один сотрудник получает одно уведомление за сохранение
  const base = { request_id: String(after.id), request_number: after.number };
  const place = `${after.client_name} — ${after.client_address}`;

  const toUser = (userId, expectedRole, event, title, body, url) => {
    if (!userId || seen.has(userId)) return;
    seen.add(userId);
    out.push({ userId, expectedRole, event, title, body, url, ...base });
  };
  // Менеджерам и администраторам тоже одно уведомление за сохранение: причины собираются и объединяются в конце
  const roleReasons = [];
  const toRoles = (roles, event, title, body) => { roleReasons.push({ roles, event, title, body }); };

  const installersAfter = installersOf(after);
  const installersBefore = installersOf(before);
  const executorsAfter = executorsOf(after);
  const cabinet = (userId) => (installersAfter.includes(userId) ? 'installer' : 'measurer');
  const link = (userId) => `/${cabinet(userId)}?highlight=${after.id}`;
  const dateStr = formatDate(after.agreed_date);

  // Отмена заявки → все назначенные исполнители (замерщик и все четыре монтажника)
  if (after.status === 'cancelled' && before.status !== 'cancelled') {
    for (const uid of executorsAfter) {
      toUser(uid, cabinet(uid), 'request_cancelled', 'Заявка отменена', `Заявка ${after.number} была отменена.`, `/${cabinet(uid)}`);
    }
  }

  // Новый замерщик
  const measurerAfter = id(after.measurer_id);
  if (measurerAfter && measurerAfter !== id(before.measurer_id)) {
    // если дата замера уже стоит (в том числе назначена этим же сохранением) — она входит в уведомление
    toUser(measurerAfter, 'measurer', 'measurement_assigned', 'Новая заявка на замер',
      time(after.agreed_date) === null ? place : `${place}, дата: ${dateStr}`, `/measurer?highlight=${after.id}`);
  }

  // Новые монтажники: только те, кого не было ни в одном из четырёх мест бригады
  const isReclamation = after.type === 'reclamation';
  for (const uid of installersAfter) {
    if (installersBefore.includes(uid)) continue;
    toUser(uid, 'installer', isReclamation ? 'reclamation_assigned' : 'installation_assigned',
      isReclamation ? 'Новая рекламация' : 'Новый монтаж', `${place}, дата: ${dateStr}`, `/installer?highlight=${after.id}`);
  }

  // Снятие: был на заявке и больше не числится ни в одной роли. Перестановка внутри бригады снятием не считается
  for (const uid of executorsOf(before)) {
    if (executorsAfter.includes(uid)) continue;
    const previousRole = installersBefore.includes(uid) ? 'installer' : 'measurer';
    toUser(uid, previousRole, 'executor_removed', 'Вы сняты с заявки', `Заявка ${after.number} передана другому исполнителю.`, '/' + previousRole);
  }

  const dateChanged = time(after.agreed_date) !== null && time(after.agreed_date) !== time(before.agreed_date);
  const hadDate = time(before.agreed_date) !== null;

  // Дата назначена или перенесена менеджером → все назначенные исполнители
  if (dateChanged && ['admin', 'manager'].includes(actorRole)) {
    for (const uid of executorsAfter) {
      toUser(uid, cabinet(uid), hadDate ? 'date_changed' : 'date_assigned', `Дата по заявке ${after.number}`, `${dateStr} — ${place}`, link(uid));
    }
  }

  // Дата согласована или перенесена → менеджерам и администраторам
  if (dateChanged) {
    const action = hadDate ? 'перенесена' : 'согласована';
    toRoles(['admin', 'manager'], hadDate ? 'date_changed' : 'date_assigned', `Дата ${action}`, `Заявка ${after.number} — ${dateStr}`);
  }

  // Работа завершена → менеджерам и администраторам
  if (['measurement_done', 'closed'].includes(after.status) && before.status !== after.status) {
    // завершение работы важнее даты: оно идёт заголовком, дата дописывается в текст
    roleReasons.unshift({ roles: ['admin', 'manager'], event: 'work_done', title: 'Работа завершена',
      body: `Заявка ${after.number} — ${typeLabels[after.type] || after.type}, ${statusLabels[after.status] || after.status}` });
  }
  if (roleReasons.length > 0) {
    const [main, ...rest] = roleReasons;
    const body = [main.body, ...rest.map((r) => `${r.title.toLowerCase()}: ${dateStr}`)].join(', ');
    out.push({ roles: main.roles, event: main.event, title: main.title, body, url: `/admin/requests?search=${encodeURIComponent(after.number)}`, ...base });
  }

  // Смена статуса → партнёру
  if (after.status !== before.status && after.partner_id) {
    toUser(id(after.partner_id), 'partner', 'status_changed', `Статус заявки ${after.number}`,
      `Новый статус: ${statusLabels[after.status] || after.status}`, `/partner?search=${encodeURIComponent(after.number)}`);
  }

  return out;
}

// Только при создании: партнёр берётся из исходного замера, а не из тела запроса.
function requestCreatedEvents(request, parent) {
  const out = [{ roles: ['admin', 'manager'], event: 'request_created',
    title: `Новая заявка ${request.number}`, body: `${request.client_name} — ${request.client_address}`,
    url: `/admin/requests?search=${encodeURIComponent(request.number)}`,
    request_id: request.id, request_number: request.number }];
  if (request.type === 'installation' && parent?.type === 'measurement' && parent.partner_id) {
    out.push({ userId: id(parent.partner_id), expectedRole: 'partner',
      event: 'measurement_to_installation', title: 'Заявка передана на монтаж',
      body: `Заявка ${request.number}`, url: `/partner?search=${encodeURIComponent(request.number)}`,
      request_id: String(request.id), request_number: request.number });
  }
  return out;
}

// Только для нового комментария. Берём авторство и этап из сохранённой строки.
function commentCreatedEvents(request, comment) {
  const author = id(comment.author_id);
  const highlight = encodeURIComponent(request.id);
  const query = `search=${encodeURIComponent(request.number)}&comment_request=${highlight}`;
  const base = {
    event: 'comment_created', title: 'Новый комментарий', body: `Заявка ${request.number}`,
    request_id: String(request.id), request_number: request.number,
    comment_id: String(comment.id), comment_stage: comment.stage,
  };
  const out = [];
  function assigned(role, userIds, url) {
    if (!commentVisible(role, comment, request.type)) return;
    for (const userId of new Set(userIds)) {
      if (userId && userId !== author) out.push({ ...base, userId, expectedRole: role, url });
    }
  }
  // В карточке могут оставаться назначения от другого этапа. В приложении
  // замерщик открывает только замеры, монтажники — монтаж и рекламации.
  if (request.type === 'measurement') {
    assigned('measurer', [id(request.measurer_id)], `/measurer?highlight=${highlight}`);
  } else if (request.type === 'installation' || request.type === 'reclamation') {
    assigned('installer', installersOf(request), `/installer?highlight=${highlight}`);
  }
  assigned('partner', [id(request.partner_id)], `/partner?${query}`);
  // У менеджера нет доступа к /admin/requests.
  out.push({ ...base, roles: ['admin'], excludeUserId: author, url: `/admin/requests?${query}` });
  out.push({ ...base, roles: ['manager'], excludeUserId: author, url: `/manager?${query}` });
  return out;
}

module.exports = { requestUpdateEvents, requestCreatedEvents, commentCreatedEvents, formatDate, INSTALLER_SLOTS, EVENTS };
