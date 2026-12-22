// Одна фоновая рассылка на сохранение. Построение событий и доставка
// не задерживают ответ API и не прерывают синхронизацию CRM.
const { requestCreatedEvents, requestUpdateEvents, commentCreatedEvents } = require('./requestEvents');

function createRequestNotifications({ push, typeLabels, statusLabels,
  report = (err) => console.error('Request notification failed:', err.message) }) {
  function publish(events) {
    return Promise.resolve().then(() => push.dispatch(events())).catch(report);
  }

  function publishRequestCreated(row, parent) {
    return publish(() => requestCreatedEvents(row, parent));
  }

  function publishUpdate(before, after, actorRole) {
    return publish(() => requestUpdateEvents(before, after, actorRole, { status: statusLabels, type: typeLabels }));
  }

  function publishComment(request, comment) {
    return publish(() => commentCreatedEvents(request, comment));
  }

  return { publishRequestCreated, publishUpdate, publishComment };
}

module.exports = { createRequestNotifications };
