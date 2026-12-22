// Подсказки для мобильных форм. Клиент передаёт только адрес и город.
// Токен DaData используется исключительно в исходящем запросе к поставщику.
const endpoint = 'https://suggestions.dadata.ru/suggestions/api/4_1/rs/suggest/address';
const regions = new Map([['Москва', ['77', '50']], ['Санкт-Петербург', ['78', '47']]]);
const unavailable = { error: 'Подсказки временно недоступны. Введите адрес вручную.' };
const maxPerMinute = 60;

function clean(value) {
  return typeof value === 'string' ? value.replace(/^(?:\s*(?:Россия|\d{6})\s*,\s*){1,2}/i, '').trim() : '';
}

function createAddressSuggestions({ token = process.env.DADATA_TOKEN, fetchImpl = fetch, now = Date.now, publicForm = false } = {}) {
  const usage = new Map();
  let nextCleanup = 0;

  return async (req, res) => {
    res.set('Cache-Control', 'no-store');
    const city = req.body?.city;
    const query = typeof req.body?.query === 'string' ? req.body.query.trim() : '';
    if (!regions.has(city) || query.length < 3 || query.length > 300) {
      return res.status(400).json({ error: 'Проверьте город и адрес.' });
    }
    if (!token?.trim()) return res.status(503).json(unavailable);
    const time = now();
    if (time >= nextCleanup) {
      for (const [id, entry] of usage) if (entry.end <= time) usage.delete(id);
      nextCleanup = time + 60000;
    }
    // Публичные формы не делят бюджет с приложением. IP задаёт Express,
    // который доверяет только локальному обратному прокси.
    const key = publicForm ? req.ip : req.user?.id;
    if (!key) return res.status(401).json({ error: 'Нет доступа' });
    let entry = usage.get(key);
    if (!entry || time >= entry.end) {
      entry = { count: 0, end: time + 60000 };
      usage.set(key, entry);
    }
    if (++entry.count > (publicForm ? 30 : maxPerMinute)) {
      res.set('Retry-After', String(Math.ceil((entry.end - time) / 1000)));
      return res.status(429).json(unavailable);
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 4000);
    const abort = () => controller.abort();
    res.once('close', abort);
    try {
      const response = await fetchImpl(endpoint, {
        method: 'POST', signal: controller.signal, redirect: 'error',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json', Authorization: 'Token ' + token.trim() },
        body: JSON.stringify({ query, count: 10, locations: regions.get(city).map(kladr_id => ({ kladr_id })) }),
      });
      if (!response.ok) {
        await response.body?.cancel();
        return res.status(response.status === 429 ? 429 : 502).json(unavailable);
      }
      const result = await response.json();
      if (!Array.isArray(result?.suggestions)) return res.status(502).json(unavailable);
      const seen = new Set();
      const suggestions = [];
      for (const item of result.suggestions) {
        const address = clean(item?.unrestricted_value) || clean(item?.value);
        if (!address || seen.has(address)) continue;
        seen.add(address);
        suggestions.push({ value: clean(item?.value) || address, address });
        if (suggestions.length === 10) break;
      }
      return res.json({ suggestions });
    } catch {
      if (!res.destroyed) return res.status(controller.signal.aborted ? 504 : 502).json(unavailable);
    } finally {
      clearTimeout(timer);
      res.off('close', abort);
    }
  };
}

module.exports = { createAddressSuggestions };
