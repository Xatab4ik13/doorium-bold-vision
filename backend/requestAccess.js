// Правила выдачи заявки и её вложений совпадают с мобильными кабинетами PrimeDoor.
const isStaff = role => role === 'admin' || role === 'manager';
const FILE_STAGE = { measurer: 'measurement', installer: 'installation', partner: 'partner' };

function canViewRequest(user, request) {
  if (!request) return false;
  if (isStaff(user.role)) return true;
  if (!user.id) return false;
  if (user.role === 'partner') return request.partner_id === user.id;
  if (user.role === 'measurer') return request.measurer_id === user.id;
  if (user.role === 'installer') {
    return [request.installer_id, request.installer_2_id, request.installer_3_id, request.installer_4_id].includes(user.id);
  }
  return false;
}

function writeProblem(user, request) {
  if (!canViewRequest(user, request)) {
    return { status: 403, error: 'Нет доступа к этой заявке' };
  }
  if (['measurer', 'installer'].includes(user.role) && request.status === 'cancelled') {
    return { status: 409, code: 'request_cancelled', error: 'Заявка отменена' };
  }
  return null;
}

// У старой PWA stage часто равен general. Если автор неизвестен, используем тип
// исходной заявки, до копирования файлов из замера в монтаж.
function photoStage(photo, requestType) {
  if (['partner', 'measurement', 'installation'].includes(photo?.stage)) return photo.stage;
  return FILE_STAGE[photo?.source] || (requestType === 'measurement' ? 'measurement' : 'installation');
}

function photoObject(photo) {
  return typeof photo === 'string' ? { url: photo } : photo;
}

function photosForRole(role, photos, requestType) {
  if (!Array.isArray(photos)) return photos;
  return photos
    .map(photoObject)
    .filter(photo => photo?.url && (role !== 'measurer' || photoStage(photo, requestType) !== 'installation'))
    .map(photo => {
      const item = { ...photo, stage: photoStage(photo, requestType) };
      if (!isStaff(role)) delete item.uploaded_by;
      return item;
    });
}

function requestForRole(user, row) {
  if (!row) return row;
  const out = { ...row };
  if ('photos' in row) out.photos = photosForRole(user.role, row.photos, row.type);
  if (user.role === 'installer') {
    delete out.partner_id;
    delete out.partner_name;
    delete out.partner_phone;
    delete out.amount;
  } else if (user.role === 'measurer') {
    delete out.partner_phone;
  }
  return out;
}

// Сведения о старом файле берём из БД. Повторная отправка всех файлов из
// карточки партнёра не меняет авторство унаследованных вложений.
function stampPhotos(user, existing, incoming, requestType, keepExisting = !isStaff(user.role)) {
  const stored = new Map();
  for (const value of Array.isArray(existing) ? existing : []) {
    const photo = photoObject(value);
    if (photo?.url) stored.set(photo.url, photo);
  }
  const result = keepExisting ? new Map(stored) : new Map();
  for (const value of Array.isArray(incoming) ? incoming : []) {
    const photo = photoObject(value);
    if (!photo?.url || result.has(photo.url)) continue;
    const old = stored.get(photo.url);
    if (old) {
      result.set(photo.url, old);
    } else {
      const stage = FILE_STAGE[user.role] || photoStage({ stage: photo.stage }, requestType);
      result.set(photo.url, { ...photo, stage, source: user.role, uploaded_by: user.id });
    }
  }
  return [...result.values()];
}

function commentVisible(role, comment, requestType) {
  return role !== 'measurer' || comment.stage === 'measurement'
    || (comment.stage === 'general' && requestType === 'measurement');
}

function commentForRole(role, comment) {
  if (role === 'installer' && comment.author_role === 'partner') {
    return { ...comment, author_id: null, author_name: 'Партнёр' };
  }
  return comment;
}

function commentStage(role, requested, fallback = 'general') {
  const own = { measurer: 'measurement', installer: 'installation' }[role];
  const stage = ['measurement', 'installation', 'general'].includes(requested) ? requested : fallback;
  if (!own) return stage;
  return stage === 'general' || stage === own ? own : null;
}

module.exports = {
  canViewRequest, writeProblem, requestForRole, photosForRole, photoStage, stampPhotos,
  commentVisible, commentForRole, commentStage,
};
