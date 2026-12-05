// Completed measurement ranking is deliberately independent of installers and partners.
function computeTopMeasurers(requests) {
  const counts = new Map();
  for (const request of requests) {
    if (request.type !== 'measurement' || !['measurement_done', 'closed'].includes(request.status)) continue;
    const id = request.measurer_id;
    if (!id) continue;
    const entry = counts.get(id) || {
      id,
      name: request.name || id,
      role: 'Замерщик',
      completed: 0,
    };
    entry.completed += 1;
    counts.set(id, entry);
  }
  return [...counts.values()].sort((a, b) => b.completed - a.completed).slice(0, 5);
}

module.exports = { computeTopMeasurers };
