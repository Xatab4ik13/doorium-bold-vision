// Изолированная проверка без сети. Оба снимка CRM рядом, PostgreSQL через PGlite.
const { resolve } = require('node:path');
const roots = { doorium: resolve(__dirname, '..'), prime: resolve(process.env.PRIMEDOOR_REPO || resolve(__dirname, '../../prime')) };
const {PGlite}=require('@electric-sql/pglite');
const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const {randomUUID}=require('node:crypto');
const names=['doorium','prime'];
const localNames=['doorium','primedoor'];
async function setup(i, id, other, send) {
  const name=names[i], db=new PGlite();
  const path=roots[name]+'/backend/';
  const sql=fs.readFileSync(path+'migrations/'+['2026-08_comments_and_extras.sql','request_comments_and_extras.sql'][i],'utf8');
  await db.exec(`CREATE TABLE users(id UUID PRIMARY KEY);
    CREATE TABLE requests (id uuid PRIMARY KEY, number text, external_id text, external_system text);
    `+sql.slice(sql.indexOf('CREATE TABLE IF NOT EXISTS request_comments'),sql.indexOf('CREATE INDEX IF NOT EXISTS idx_request_comments_request')));
  await db.query('INSERT INTO requests VALUES($1,$2,$3,$4)',[id,'REQ-'+i,other,localNames[1-i]]);
  const pool={query:(sql, args)=>sql.startsWith('--')?db.exec(sql):db.query(sql,args), connect:async()=>({query:pool.query,release(){}})};
  const alerts=[], errors=[];
  const {createBridge}=require(path+'bridgeComments.js');
  const api=createBridge({local:localNames[i],remote:localNames[1-i],url:'https://local.invalid',
    send,key:'mock',pool,notify:(req,c)=>alerts.push(c.text),log:(...a)=>errors.push(a)});
  await api.start(0);
  await api.start(0);
  const read=async(sql)=> (await db.query(sql)).rows;
  return {db,api,alerts,errors,read,add:async(text)=>(await db.query(
    "INSERT INTO request_comments(request_id,text,author_name,author_role,stage) VALUES ($1,$2,'Тест','manager','measurement') RETURNING id",[id,text])).rows[0].id};
}
test('two PostgreSQL databases, real queue & receiving routes',async t=>{
 const ids=[randomUUID(),randomUUID()], pair=[], sent=[];
 let loseAck=false;
 const receive=async (idx,body)=>{
    const res={statusCode:200,status(s){this.statusCode=s;return this},json(r){this.result=r}};
    await pair[idx].api.handle({body},res);
    return res;
 };
 const send=i=>async(url,opts)=>{
    assert.equal(url,'https://local.invalid/api/bridge/comments');
    const payload=JSON.parse(opts.body);
    sent.push(payload);
    const res=await receive(1-i,payload);
    if(loseAck){loseAck=false;throw Error('lost ACK')}
    return {ok:res.statusCode===200,status:res.statusCode,json:async()=>res.result};
 };
 try{
   for(let i=0;i<2;i++) pair.push(await setup(i,ids[i],ids[1-i],send(i)));
   for(let i=0;i<2;i++){
     const a=pair[i],b=pair[1-i];
     const visible=()=>b.read('SELECT text,stage FROM request_comments WHERE external_id IS NOT NULL');
     const queue=()=>a.read('SELECT * FROM bridge_comment_outbox');
     const id=await a.add('Первый');
     assert.equal((await queue()).length,1);
     loseAck=true;
     await a.api.flush();
     assert.deepEqual(a.errors.pop(),['Bridge comment delivery deferred:','lost ACK']);
     assert.deepEqual(await visible(),[{text:'Первый',stage:'measurement'}]);
     assert.equal((await queue()).length,1);
     assert.equal((await b.read('SELECT * FROM bridge_comment_outbox')).length,0,'no echo');
     const first=sent.at(-1);
     await a.db.query("UPDATE bridge_comment_outbox SET due_at=now()");
     await a.api.flush();
     assert.deepEqual(b.alerts,['Первый'],'no duplicate notifications after lost ACK');
     assert.equal((await queue()).length,0);
     await a.db.query("UPDATE request_comments SET text='Новая редакция' WHERE id=$1",[id]);
     await a.api.flush();
     assert.deepEqual(await visible(),[{text:'Новая редакция',stage:'measurement'}]);
     assert.equal((await receive(1-i,first)).result.duplicate,true);
     assert.equal((await receive(1-i,{...first,source_request_id:randomUUID()})).statusCode,404);
     assert.deepEqual(await visible(),[{text:'Новая редакция',stage:'measurement'}]);
     if(i===0) await a.db.query("UPDATE request_comments SET is_deleted=TRUE,text='' WHERE id=$1",[id]);
     else await a.db.query("DELETE FROM request_comments WHERE id=$1",[id]);
     await a.api.flush();
     assert.deepEqual(await visible(),[]);
     assert.equal((await receive(1-i,first)).result.duplicate,true);
     assert.deepEqual(await visible(),[]);
     await a.db.query('UPDATE requests SET external_id=NULL');
     await a.add('До передачи');
     assert.equal((await queue()).length,0);
     await a.db.query('UPDATE requests SET external_id=$1',[ids[1-i]]);
     await a.api.replay(ids[i]);
     assert.deepEqual(await visible(),[{text:'До передачи',stage:'measurement'}]);
     assert.deepEqual(b.alerts,['Первый'],'history replay is silent');
     await a.db.exec("BEGIN; UPDATE request_comments SET text='Откат' WHERE external_id IS NULL; ROLLBACK");
     assert.equal((await queue()).length,0);
     assert.deepEqual(a.errors,[]);assert.deepEqual(b.errors,[]);
     t.diagnostic(localNames[i]+' → '+localNames[1-i]+' OK');
   }
   for (const a of pair) {
     await a.db.query('DELETE FROM requests');
     assert.deepEqual(await a.read('SELECT * FROM bridge_comment_outbox'),[]);
   }
 }finally{ for (const a of pair) await a.db.close(); }
});
