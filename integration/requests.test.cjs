// Проверка реальных обработчиков REST и запросов SQL с одноразовыми базами без сети.
const { resolve } = require('node:path');
const roots = { doorium: resolve(__dirname, '..'), prime: resolve(process.env.PRIMEDOOR_REPO || resolve(__dirname, '../../prime')) };
const {PGlite}=require('@electric-sql/pglite');
const {test}=require('node:test');
const assert=require('node:assert/strict');
const {readFileSync}=require('node:fs');
const vm=require('node:vm');
const file=(name)=>readFileSync(resolve(roots[name.split('/')[0]], name.slice(name.indexOf('/')+1)), 'utf8');
const repo=['doorium','prime'];
const api=['https://doorium.invalid','https://prime.invalid'];
const storage=['pencil_cases','penals'];
async function setup(i,remote) {
 const db=new PGlite();
 const schema=file('doorium/backend/schema.sql');
 await db.exec(schema.slice(schema.indexOf('CREATE TABLE IF NOT EXISTS users'),schema.indexOf('CREATE TABLE IF NOT EXISTS articles'))+
 schema.slice(schema.indexOf('CREATE TABLE IF NOT EXISTS bridge_rejected'),schema.indexOf('CREATE TABLE IF NOT EXISTS employee_absences'))+
 ' ALTER TABLE requests ADD COLUMN entrance_panels INTEGER, ADD COLUMN baseboard_meters NUMERIC(10,2), ADD COLUMN portals INTEGER, ADD COLUMN '+storage[i]+' INTEGER;');
 const source=file(repo[i]+'/backend/server.js');
 const extract=(a,b)=>{
   let ix=source.indexOf(a),end=source.indexOf(b,ix+1);assert.ok(ix>=0&&end>ix,a);
   return source.slice(ix,end);
 };
 const code=extract('function normalizePhone(', '\n}')+'\n}\n'+(i===0?
   extract('// === Bridge API', '// Auto-add external columns')+extract('// Auto-sync local updates','// === Bridge comments'):
   extract('const dooriumFields =', "app.put('/api/requests/:id'")+extract('const statusToDoorium =','// Bridge auth middleware')+
   extract("app.post('/api/bridge/send/:id'","// === Карточки сотрудников"));
 const handlers={},errors=[],evts=[],app={};
 for (const m of ['post','put','get']) app[m]=(path,...args)=>handlers[m.toUpperCase()+' '+path]=args.at(-1);
 const pool={query:(q,p)=>db.query(q,p)};
 pool.connect=async()=>({query:pool.query,release(){}});
 const c=vm.createContext({
   app,pool,auth(){},hasClosedAtColumn:true,
   withTx:fn=>db.transaction(tx=>fn(tx)),statusLabels:{},typeLabels:{},requestForRole:(_,row)=>row,
   requestUpdateEvents:require(resolve(roots.prime, 'backend/requestEvents')).requestUpdateEvents,
   push:{dispatch:events=>evts.push(...events)},publishRequestCreated(){},publishUpdate(){},
   ...(i?{bridgeAuth(){}}:{}),commentsBridge:{replay:async()=>{}},bridgePushAllComments:async()=>{},
   process:{env:{PRIMEDOOR_API_KEY:'test',PRIMEDOOR_API_URL:api[1],PUBLIC_API_URL:api[0]}},SITE_URL:api[i],
   DOORIUM_API_URL:api[0],DOORIUM_API_KEY:'test',AbortSignal,
   console:{error:(...a)=>errors.push(a.map(x=>x.message||x).join(' ')),info(){},log(){},warn(){}},
   fetch:async (url,opts)=>{
     const target=new URL(url);assert.equal(target.origin,api[1-i]);
     const r=await remote(opts.method||'GET',target.pathname,opts.body?JSON.parse(opts.body):{});
     return {ok:r.statusCode===200,status:r.statusCode,json:async()=>r.data};
   }
 });
 vm.runInContext(code,c);
 const run=async (method,path,body={})=>{
    const id=path.split('/').at(-1);
    const pattern=path.replace(/\/(update|send|sync|status)\/[\da-f-]+$/,(_,act)=>'/'+act+'/:'+(act==='status'?'externalId':'id'));
    const res={statusCode:200,status(n){this.statusCode=n;return this;},json(v){this.data=v}};
    const fn=handlers[method+' '+pattern]; assert.ok(fn,method+' '+pattern);
    await fn({user:{role:'admin'},params:{id,externalId:id},body},res);
    return res;
 };
 const read=async id=>(await db.query('SELECT * FROM requests WHERE id=$1',[id])).rows[0];
 return {db,run,read,errors,auto:async id=>i===0?c.bridgeAutoSync(id):c.bridgeAutoSyncToDoorium(await read(id)),evts};
}
test('transfer, change, manual sync and repeated delivery on two isolated CRMs',async t=>{
 const pair=[];
 try {
   for(let i=0;i<2;i++) pair.push(await setup(i,(...params)=>pair[1-i].run(...params)));
   for(let i=0;i<2;i++) {
     const a=pair[i],b=pair[1-i], col=storage[i], other=storage[1-i];
     const id=(await a.db.query(`INSERT INTO requests(number,client_name,client_phone,client_address,type,status,amount,notes,${col},baseboard_meters,entrance_panels,portals,photos,extra_name,status_comment)
       VALUES($1,'Тест','+70000000000','Адрес','installation','new',0,'заметка',2,12.75,0,3,'[{"url":"/api/files/test.jpg","stage":"partner"}]','Доп','Тестовый комментарий') RETURNING id`,['REQ-0'+(711+i)])).rows[0].id;
     const r=await a.run('POST','/api/bridge/send/'+id);
     assert.equal(r.statusCode,200,JSON.stringify([r.data,a.errors,b.errors]));
     const linked=(await a.read(id)).external_id;
     const initial=await b.read(linked);
     assert.equal(initial.external_id,id);assert.equal(initial[other],2);
     assert.equal(initial.photos[0].url,api[i]+'/api/files/test.jpg');
     assert.equal(initial.entrance_panels,0);assert.equal(initial.portals,3);
     assert.equal(Number(initial.baseboard_meters),12.75);
     assert.equal(initial.status_comment,'Тестовый комментарий');
     assert.equal(initial.extra_name,'Доп');assert.notEqual(initial.amount,null); assert.equal(Number(initial.amount),0);
     assert.notEqual(initial.number,r.data.number);
     await b.db.query("UPDATE requests SET "+other+"=0, extra_name='', notes='', agreed_date='2027-02-14', status='date_agreed' WHERE id=$1",[linked]);
     await b.auto(linked);await b.auto(linked);
     assert.deepEqual(a.errors,[]);assert.deepEqual(b.errors,[]);
     const updated=await a.read(id);
     assert.equal(updated[col],0);assert.equal(updated.extra_name,'');assert.equal(updated.notes,'');
     assert.equal(updated.status,'date_agreed');assert.equal(updated.number,r.data.number);
     await b.db.query("UPDATE requests SET "+other+"=4,status_comment='',baseboard_meters=0 WHERE id=$1",[linked]);
     const res=await a.run('POST','/api/bridge/sync/'+id);
     assert.equal(res.statusCode,200,JSON.stringify([res.data,a.errors,b.errors]));
     const pulled=await a.read(id);
     assert.equal(pulled[col],4);assert.equal(pulled.status_comment,'');assert.equal(Number(pulled.baseboard_meters),0);
     const repeat=await b.run('POST','/api/bridge/receive',{source_id:id,source_system:i?'primedoor':'doorium',client_name:'Тест',client_phone:'+70000000000',notes:'Ещё'});
     assert.equal(repeat.statusCode,200,JSON.stringify([repeat.data,a.errors,b.errors]));
     assert.equal(repeat.data.id,linked);assert.equal((await b.read(linked))[other],4);
     assert.equal((await b.read(linked)).notes,'Ещё');
     t.diagnostic(repo[i]+' → '+repo[1-i]+' OK');
   }
 }finally{ for(const a of pair) await a.db.close(); }
});
