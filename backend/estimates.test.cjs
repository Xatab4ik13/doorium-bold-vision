const {test} = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('node:fs');
const source = fs.readFileSync(__dirname + '/server.js','utf8');
const section = source.slice(source.indexOf('// === Estimates ==='),source.indexOf('// === Startup: check closed_at'));
function harness() {
  const queries = [], handlers = {}, app = {};
  for (const method of ['get','put','post','delete']) {
    app[method] = (path, _, fn) => { handlers[method+' '+path]=fn; };
  }
  const est={id:'est',created_by:'owner',items:[{name:'Двери'}],discount:4,total:12500};
  const pool = { async query(sql, params) {
    queries.push({sql,params});
    return {rows:[est]};
  }};
  const sync = require('./syncGuard');
  pool.connect = async () => ({
    query: (sql, params) => /^(BEGIN|ROLLBACK|COMMIT)$/.test(sql) ? {} : pool.query(sql, params),
    release() {},
  });
  vm.runInNewContext(section, {app,auth() {},pool,...sync,syncWrite:sync.createSyncWriter(pool)});
  return {queries,async call(path,role,id='viewer') {
    const res={code:200,status(n){this.code=n;return this;},json(body){this.body=body;}};
    await handlers[path]({user:{role,id},query:{},params:{id:'est'},body:{client_name:'Тест'}},res);
    return res.code;
  }};
}
test('personal estimates are owner-only and only installers may delete their own', async () => {
  for (const role of ['partner','measurer','installer']) {
    const h=harness();
    await h.call('get /api/estimates',role);
    assert.match(h.queries[0].sql,/created_by = \$1/);
    assert.equal(h.queries[0].params[0],'viewer');
    for(const method of ['get','put']) {
      assert.equal(await h.call(method+' /api/estimates/:id',role),403);
      assert.equal(await h.call(method+' /api/estimates/:id',role,'owner'),200);
    }
    const canDelete = role === 'installer';
    assert.equal(await h.call('delete /api/estimates/:id', role), 403);
    assert.equal(await h.call('delete /api/estimates/:id', role, 'owner'), canDelete ? 200 : 403);
    assert.equal(h.queries.filter(q => q.sql.startsWith('DELETE FROM estimates')).length, canDelete ? 1 : 0);
  }
});
test('office can edit saved estimates; a contact change retains lines, discount and total', async () => {
  for (const role of ['manager','admin']) {
    const h=harness();
    assert.equal(await h.call('put /api/estimates/:id',role),200);
    assert.deepEqual(Array.from(h.queries.at(-1).params.slice(4,7)),['[{"name":"Двери"}]',4,12500]);
    assert.equal(await h.call('delete /api/estimates/:id',role),200);
  }
});
