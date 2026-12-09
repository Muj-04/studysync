const {test}=require('node:test');const assert=require('node:assert/strict');const {loadSource}=require('./load-source.cjs');
function setup(){
 const values=new Map();let owner='a';let remoteRevision=3;let rows=[];let lost=false;let missingAck=false;const requests=[];const receipts=new Map();
 const client={auth:{getUser:async()=>({data:{user:{id:owner}}})},rpc:async(name,args)=>{
  if(name==='read_document_collection_v2')return{data:{rows,revisions:{'1':remoteRevision}},error:null};
  requests.push(args);if(receipts.has(args.p_write_id))return{data:receipts.get(args.p_write_id),error:null};
  if(args.p_expected_revision!==remoteRevision)return{error:{code:'PDC01',message:'DOCUMENT_CONFLICT'}};
  rows=args.p_rows;remoteRevision++;receipts.set(args.p_write_id,remoteRevision);
  if(lost){lost=false;throw Error('response lost');}return{data:missingAck?null:remoteRevision,error:null};
 }};
 const api=loadSource('src/lib/supabase/documentCollections.ts',{
 './client':{createClient:()=>client},'./documentProtocol':{
  knownDocumentGeneration:()=> 'generation',requireDocumentGeneration:async()=> 'generation',
  assertDocumentOwner:async expected=>{if(owner!==expected)throw Error('account changed');},
  DocumentConflictError:class extends Error{code='DOCUMENT_CONFLICT';}
 },'@/lib/storage':{storageKeys:prefix=>[...values.keys()].filter(key=>key.startsWith(prefix)),storageRemove:key=>values.delete(key),storageGet:k=>values.has(k)?JSON.parse(values.get(k)):null,storageSet:(k,v)=>{values.set(k,JSON.stringify(v));return true;}}
 });
 return{api,client,requests,values,setOwner:v=>owner=v,remote:()=>{remoteRevision++;rows=[{content:'peer'}];},lose:()=>lost=true,missing:()=>missingAck=true,rows:()=>rows};
}
test('unknown baseline retains edits without sending an overwrite',async()=>{
 const f=setup();await assert.rejects(f.api.writeDocumentCollection('text_notes','doc',[{content:'offline'}],'1','a'),/revision/i);assert.equal(f.requests.length,0);assert.match([...f.values.values()].join(''),/offline/);
});
test('a newer remote revision conflicts and retains local payload',async()=>{
 const f=setup();await f.api.readDocumentCollection('text_notes','doc');f.remote();await assert.rejects(f.api.writeDocumentCollection('text_notes','doc',[{content:'mine'}],'1','a'));assert.deepEqual(f.rows(),[{content:'peer'}]);assert.match([...f.values.values()].join(''),/mine/);
});
test('lost acknowledgement replays the same operation once without overwriting a peer',async()=>{
 const f=setup();await f.api.readDocumentCollection('text_notes','doc');f.lose();await assert.rejects(f.api.writeDocumentCollection('text_notes','doc',[{content:'mine'}],'1','a'),/lost/);f.remote();await f.api.retryPendingDocumentWrites('a');assert.equal(f.requests[0].p_write_id,f.requests[1].p_write_id);assert.deepEqual(f.rows(),[{content:'peer'}]);
});
test('account switch stops durable replay and leaves owner work intact',async()=>{
 const f=setup();await f.api.readDocumentCollection('text_notes','doc');f.lose();await assert.rejects(f.api.writeDocumentCollection('text_notes','doc',[{content:'mine'}],'1','a'));f.setOwner('b');await f.api.retryPendingDocumentWrites('a');assert.equal(f.requests.length,1);assert.match([...f.values.values()].join(''),/mine/);
});

test('a null acknowledgement retains the operation for idempotent recovery', async()=>{
 const f=setup();await f.api.readDocumentCollection('text_notes','doc');f.missing();await assert.rejects(f.api.writeDocumentCollection('text_notes','doc',[{content:'keep'}],'1','a'),/acknowledgement/);assert.match([...f.values.values()].join(''),/keep/);await f.api.retryPendingDocumentWrites('a');assert.equal(f.requests[0].p_write_id,f.requests[1].p_write_id);
});

test('a deferred hydration read does not certify a baseline until explicitly adopted', async()=>{
 const f=setup(); const observed=[];
 await f.api.readDocumentCollection('text_notes','doc',{accept:(_collection,_rows,observe)=>observed.push(observe)});
 await assert.rejects(f.api.writeDocumentCollection('text_notes','doc',[{content:'cached edit during load'}],'1','a'),/revision/i);
 assert.equal(f.requests.length,0);
 observed[0]();
 assert.match([...f.values.values()].join(''),/cached edit during load/);
});
test('adopting a successful deferred read enables a clean editor write', async()=>{
 const f=setup(); const observed=[];
 await f.api.readDocumentCollection('text_notes','doc',{accept:(_collection,_rows,observe)=>observed.push(observe)});
 observed[0]();
 await f.api.writeDocumentCollection('text_notes','doc',[{content:'new edit'}],'1','a');
 assert.equal(f.requests[0].p_expected_revision,3);
});

test('a save made while offline is queued and sent by the next retry', async()=>{
 const f=setup(); await f.api.readDocumentCollection('text_notes','doc');
 // Offline: every network call fails; the session stored in the browser still names the owner.
 const realRpc=f.client.rpc, realGetUser=f.client.auth.getUser;
 f.client.auth.getSession=async()=>({data:{session:{user:{id:'a'}}}});
 f.client.auth.getUser=async()=>{throw new TypeError('Failed to fetch');};
 f.client.rpc=async()=>{throw new TypeError('Failed to fetch');};
 await assert.rejects(f.api.writeDocumentCollection('text_notes','doc',[{content:'drawn offline'}],'1','a'));
 const queued=[...f.values.entries()].filter(([k])=>k.includes(':write:')&&!k.endsWith(':attempt')).map(([,v])=>JSON.parse(v));
 assert.equal(queued.length,1); assert.equal(queued[0].status,'pending'); assert.equal(queued[0].expectedRevision,3);
 // Back online.
 f.client.rpc=realRpc; f.client.auth.getUser=realGetUser;
 await f.api.retryPendingDocumentWrites('a');
 assert.deepEqual(f.rows(),[{content:'drawn offline'}]);
 assert.equal([...f.values.keys()].filter(k=>k.includes(':write:')&&!k.endsWith(':attempt')).length,0);
});
test('offline staging never takes a different account from the browser session', async()=>{
 const f=setup(); f.client.auth.getSession=async()=>({data:{session:{user:{id:'b'}}}});
 await assert.rejects(f.api.writeDocumentCollection('text_notes','doc',[{content:'x'}],'1','a'),/account changed/);
 assert.equal([...f.values.keys()].filter(k=>k.includes(':write:')).length,0);
});
