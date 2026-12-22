const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createBridge, receive } = require('./bridgeComments');

test('outbox only acknowledges the exact revision after explicit success', async () => {
  for (const [status, result] of [[200,{success:true}],[200,{}],[503,{}],[404,{success:true}]]) {
    const writes=[];
    const pool = { query: async (sql, params) => {
      if (sql.includes('to_regclass')) return { rows: [{ installed:true }] };
      if (sql.includes('WITH jobs')) return { rows: [{ request_id:'r', comment_id:'c',
        revision:'42', attempts:1, target:'remote', item:{ text:'Новый текст', stage:'measurement' } }] };
      writes.push({sql,params});
    }};
    const bridge = createBridge({pool, local:'doorium',remote:'primedoor',url:'https://remote.invalid',key:'test',
      log(){},send:async (_,options)=>{
        const payload=JSON.parse(options.body);
        assert.equal(payload.comment_id,'c');
        assert.equal(payload.revision,'42');
        assert.equal(payload.source_request_id,'r');
        assert.equal(payload.target_request_id,'remote');
        return {status,ok:status===200,json:async()=>result};
      }});
    await bridge.start(0);
    await bridge.flush();
    assert.equal(writes.length,1);
    assert.equal(writes[0].sql.startsWith('DELETE'),status===200 && !!result.success);
    assert.deepEqual(writes[0].params.slice(0,3),['r','c','42']);
  }
});
test('a late delivery never modifies the comment or sends a second event', async () => {
  const calls=[];
  const db={release(){calls.push('release');},async query(sql){
    calls.push(sql.split(' ')[0]);
    return {rows:sql.includes('FROM requests')?[{id:'r'}]:[]};
  }};
  const result = await receive({connect:async()=>db},'primedoor',{
    source_system:'primedoor', target_request_id:'r', source_request_id:'other', comment_id:'c', text:'Тест', revision:'2',
  });
  assert.deepEqual(result,{duplicate:true});
  assert.deepEqual(calls,['BEGIN','SELECT','INSERT','COMMIT','release']);
});
