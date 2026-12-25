const {test}=require('node:test');
const assert=require('node:assert/strict');
const {loadSource}=require('./load-source.cjs');
function fixture(data=new Map()){let writable=true;const out=loadSource('src/lib/documentOutbox.ts',{'@/lib/storage':{storageKeys:prefix=>[...data.keys()].filter(k=>k.startsWith(prefix)),storageRemove:k=>data.delete(k),storageGet:k=>structuredClone(data.get(k)??null),storageSet:(k,v)=>{if(!writable)return false;data.set(k,structuredClone(v));return true;}}});return {...out,data,failStorage:()=>writable=false};}
const scope={ownerId:'A',documentId:'doc',generation:'gen',collection:'drawings',pageKey:'1'};
test('unknown baseline remains blocked after newer cloud snapshot',()=>{const f=fixture();const e=f.stageDocumentWrite(scope,[{data:'mine'}]);f.observeDocumentCollection(scope,9);assert.equal(f.listDocumentWrites('A')[0].expectedRevision,null);assert.equal(e.status,'blocked');});
test('delayed acknowledgement keeps newer payload and advances only local successor',()=>{const f=fixture();f.observeDocumentCollection(scope,3);const first=f.stageDocumentWrite(scope,[{data:'first'}]);f.markDocumentWriteInFlight(first.writeId);const second=f.stageDocumentWrite(scope,[{data:'second'}]);f.observeDocumentCollection(scope,30);f.acknowledgeDocumentWrite(first,4);f.releaseDocumentWriteInFlight(first.writeId);const pending=f.listDocumentWrites('A');assert.equal(pending.length,1);assert.equal(pending[0].writeId,second.writeId);assert.equal(pending[0].expectedRevision,4);assert.deepEqual(pending[0].rows,[{data:'second'}]);});
test('account switches cancel replay before next write and never expose other account',async()=>{const f=fixture();f.observeDocumentCollection(scope,0);f.stageDocumentWrite(scope,[1]);f.stageDocumentWrite({...scope,pageKey:'2'},[2]);let owner='A';let calls=0;await f.retryDocumentWrites('A',async()=>{calls++;owner='B';return 1;},async()=>owner);assert.equal(calls,1);assert.deepEqual(f.listDocumentWrites('B'),[]);assert.equal(f.listDocumentWrites('A').length,2);});
test('remote deletion retains payload and prevents automatic replay',async()=>{const f=fixture();f.observeDocumentCollection(scope,1);f.stageDocumentWrite(scope,[{data:'keep'}]);f.cancelDocumentWrites('A','doc','Document deleted');let calls=0;await f.retryDocumentWrites('A',async()=>{calls++;return 2;},async()=> 'A');assert.equal(calls,0);assert.deepEqual(f.listDocumentWrites('A')[0].rows,[{data:'keep'}]);});
test('a write that does not fit in storage is kept in memory and still sent',async()=>{const f=fixture();f.observeDocumentCollection(scope,2);f.failStorage();const entry=f.stageDocumentWrite(scope,[{ink:'big'}]);assert.equal(f.hasMemoryOnlyDocumentWrites('A'),true,'the panel can warn that only memory holds it');assert.deepEqual(f.listDocumentWrites('A').map(e=>e.writeId),[entry.writeId]);const sent=[];await f.retryDocumentWrites('A',async e=>{sent.push(e);return 3;},async()=>'A');assert.equal(sent.length,1);assert.deepEqual(sent[0].rows,[{ink:'big'}]);assert.equal(sent[0].expectedRevision,2);assert.equal(f.listDocumentWrites('A').length,0,'acknowledged and cleared');assert.equal(f.hasMemoryOnlyDocumentWrites('A'),false);});
test('reconnect retries same write id and ack removes only confirmed entry',async()=>{const f=fixture();f.observeDocumentCollection(scope,2);const entry=f.stageDocumentWrite(scope,[1]);const ids=[];await f.retryDocumentWrites('A',async e=>{ids.push(e.writeId);throw Error('offline');},async()=> 'A');assert.equal(f.listDocumentWrites('A').length,1);await f.retryDocumentWrites('A',async e=>{ids.push(e.writeId);return 3;},async()=> 'A');assert.deepEqual(ids,[entry.writeId,entry.writeId]);assert.equal(f.listDocumentWrites('A').length,0);});
test('cancelled write keeps its payload after a delayed success acknowledgement',()=>{const f=fixture();f.observeDocumentCollection(scope,1);const entry=f.stageDocumentWrite(scope,[{ink:'keep'}]);f.cancelDocumentWrites('A','doc','deleted');f.acknowledgeDocumentWrite(entry,2);assert.equal(f.listDocumentWrites('A').length,1);assert.equal(f.listDocumentWrites('A')[0].status,'conflict');});
test('bounded replay advances past permanently failed first twenty scopes',async()=>{const f=fixture();for(let i=0;i<21;i++){const s={...scope,pageKey:String(i)};f.observeDocumentCollection(s,0);f.stageDocumentWrite(s,[i]);}const calls=[];const execute=async entry=>{calls.push(entry.pageKey);if(entry.pageKey!=='20')throw Error('offline');return 1;};await f.retryDocumentWrites('A',execute,async()=> 'A');await f.retryDocumentWrites('A',execute,async()=> 'A');assert.ok(calls.includes('20'));assert.equal(f.listDocumentWrites('A').length,20);});
test('malformed stored write fails closed rather than disappearing from recovery',()=>{const f=fixture();f.data.set('studysync_document_outbox_A:write:broken',null);assert.throws(()=>f.listDocumentWrites('A'),/unreadable/i);});

test('a peer tab read cannot advance the revision behind a stale editor', () => {
  const data = new Map(); const stale = fixture(data); const peer = fixture(data);
  stale.observeDocumentCollection(scope, 3);
  peer.observeDocumentCollection(scope, 4);
  assert.equal(stale.stageDocumentWrite(scope, [{ content: 'stale' }]).expectedRevision, 3);
});
test('a peer acknowledgement cannot rebase a stale tab successor', () => {
  const data = new Map(); const first = fixture(data); const stale = fixture(data);
  first.observeDocumentCollection(scope, 3); stale.observeDocumentCollection(scope, 3);
  const saved = first.stageDocumentWrite(scope, [{ content: 'new' }]);
  const pending = stale.stageDocumentWrite(scope, [{ content: 'stale' }]);
  first.acknowledgeDocumentWrite(saved, 4);
  assert.equal(stale.listDocumentWrites('A').find(write => write.writeId === pending.writeId).expectedRevision, 3);
});
test('a reloaded tab cannot treat a persisted baseline as an observed snapshot', () => {
  const data = new Map(); fixture(data).observeDocumentCollection(scope, 4);
  const reloaded = fixture(data);
  assert.equal(reloaded.stageDocumentWrite(scope, [{ content: 'cached edit' }]).status, 'blocked');
});
test('another tab can replay a saved writer chain without rebasing its own editor', async () => {
  const data = new Map(); const source = fixture(data); const retrying = fixture(data);
  source.observeDocumentCollection(scope, 3); retrying.observeDocumentCollection(scope, 3);
  const first = source.stageDocumentWrite(scope, [{ content: 'first' }]);
  source.markDocumentWriteInFlight(first.writeId); // first was on its way when the next stroke came
  const second = source.stageDocumentWrite(scope, [{ content: 'second' }]);
  source.releaseDocumentWriteInFlight(first.writeId);
  await retrying.retryDocumentWrites('A', async () => 4, async () => 'A');
  assert.equal(retrying.listDocumentWrites('A').find(write => write.writeId === second.writeId).expectedRevision, 4);
  assert.equal(retrying.stageDocumentWrite(scope, [{ content: 'stale peer' }]).expectedRevision, 3);
});
test('legacy writes remain retryable but their unproven successors are not rebased', async () => {
  const f = fixture(); f.observeDocumentCollection(scope, 3);
  const first = f.stageDocumentWrite(scope, [1]); const second = f.stageDocumentWrite(scope, [2]);
  for (const [key, value] of f.data) if (value?.writeId) { delete value.writerId; f.data.set(key, value); }
  await f.retryDocumentWrites('A', async entry => { assert.equal(entry.writeId, first.writeId); return 4; }, async () => 'A');
  assert.equal(f.listDocumentWrites('A').find(write => write.writeId === second.writeId).expectedRevision, 3);
});
test('a refresh rejected by a locally edited view cannot advance its write baseline', () => {
  const f = fixture(); f.observeDocumentCollection(scope, 3);
  const saved = f.stageDocumentWrite(scope, [{ content: 'local' }]);
  f.acknowledgeDocumentWrite(saved, 4);
  f.observeDocumentCollection(scope, 5); // Hook retains its edited view rather than adopting rows.
  assert.equal(f.stageDocumentWrite(scope, [{ content: 'more local' }]).expectedRevision, 4);
});
test('a raw edit before debounce freezes the baseline before a hydration read completes', () => {
  const f = fixture(); f.observeDocumentCollection(scope, 3);
  f.markDocumentCollectionEdited('A', 'doc', 'drawings', '1');
  f.observeDocumentCollection(scope, 4);
  assert.equal(f.stageDocumentWrite(scope, [{ content: 'raw edit' }]).expectedRevision, 3);
});
test('first raw edit on an empty adopted page captures its pre-edit zero baseline', () => {
  const f=fixture();
  f.observeDocumentCollectionSnapshot(scope, {});
  f.markDocumentCollectionEdited('A','doc','drawings','1');
  assert.equal(f.stageDocumentWrite(scope,[{canvas_data:'first stroke'}]).expectedRevision,0);
});
test('an empty snapshot adopted after a raw edit cannot manufacture its baseline', () => {
  const f=fixture();
  f.markDocumentCollectionEdited('A','doc','drawings','1');
  f.observeDocumentCollectionSnapshot(scope, {});
  assert.equal(f.stageDocumentWrite(scope,[{canvas_data:'early stroke'}]).expectedRevision,null);
});

test('a merged list edited while loading takes the read revision and replaces its blocked writes', () => {
  const f = fixture();
  const bm = { ownerId: 'A', documentId: 'doc', generation: 'gen', collection: 'bookmarks', pageKey: '' };
  f.withholdDocumentCollection('A', 'doc', 'bookmarks', '');
  f.markDocumentCollectionEdited('A', 'doc', 'bookmarks');
  const blocked = f.stageDocumentWrite(bm, [{ id: 'local' }]);
  assert.equal(blocked.status, 'blocked');
  // The read finishes: snapshot known, scope admitted, but the edited scope is not observed.
  f.observeDocumentCollectionSnapshot(bm, { '': 5 });
  f.admitDocumentCollection('A', 'doc', 'bookmarks', '');
  f.observeDocumentCollection(bm, 5);
  assert.equal(f.stageDocumentWrite(bm, [{ id: 'local' }]).status, 'blocked', 'without adopting, saves stay blocked');
  assert.equal(f.adoptMergedDocumentRevision('A', 'doc', 'bookmarks'), true);
  const merged = f.stageDocumentWrite(bm, [{ id: 'remote' }, { id: 'local' }]);
  assert.equal(merged.status, 'pending');
  assert.equal(merged.expectedRevision, 5);
  assert.deepEqual(f.listDocumentWrites('A').map(e => e.writeId), [merged.writeId], 'blocked writes are replaced');
});
test('adopting is refused while the scope is still loading', () => {
  const f = fixture();
  f.observeDocumentCollectionSnapshot({ ownerId: 'A', documentId: 'doc', generation: 'gen', collection: 'bookmarks', pageKey: '' }, { '': 2 });
  f.withholdDocumentCollection('A', 'doc', 'bookmarks', '');
  assert.equal(f.adoptMergedDocumentRevision('A', 'doc', 'bookmarks'), false);
});
test('a bookmark queued before the document was registered is replaced by the merged save', () => {
  const f = fixture();
  // Saved in the first moment after opening: the generation is not known yet.
  const early = f.stageDocumentWrite({ ownerId: 'A', documentId: 'doc', generation: 'unknown', collection: 'bookmarks', pageKey: '' }, [{ id: 'local' }]);
  assert.equal(early.status, 'blocked');
  // Registered, read, merged and saved with the real generation.
  const bm = { ownerId: 'A', documentId: 'doc', generation: 'gen', collection: 'bookmarks', pageKey: '' };
  f.observeDocumentCollectionSnapshot(bm, { '': 0 });
  assert.equal(f.adoptMergedDocumentRevision('A', 'doc', 'bookmarks'), true);
  const merged = f.stageDocumentWrite(bm, [{ id: 'local' }]);
  assert.equal(merged.status, 'pending');
  assert.deepEqual(f.listDocumentWrites('A').map(e => e.writeId), [merged.writeId], 'the early blocked write is gone');
});
test('blocked writes of other documents, collections or pages are left alone', () => {
  const f = fixture();
  const other = f.stageDocumentWrite({ ownerId: 'A', documentId: 'other', generation: 'unknown', collection: 'bookmarks', pageKey: '' }, [{ id: 'x' }]);
  const drawing = f.stageDocumentWrite({ ownerId: 'A', documentId: 'doc', generation: 'unknown', collection: 'drawings', pageKey: '1' }, [{ data: 'd' }]);
  const bm = { ownerId: 'A', documentId: 'doc', generation: 'gen', collection: 'bookmarks', pageKey: '' };
  f.observeDocumentCollectionSnapshot(bm, { '': 0 });
  f.adoptMergedDocumentRevision('A', 'doc', 'bookmarks');
  const merged = f.stageDocumentWrite(bm, [{ id: 'local' }]);
  assert.deepEqual(new Set(f.listDocumentWrites('A').map(e => e.writeId)), new Set([other.writeId, drawing.writeId, merged.writeId]));
});
test('a drawing queued before registration is sent by the next retry, without editing the page again', async () => {
  const f = fixture();
  // Stroke on page 1 in the first second: generation not known yet.
  const early = f.stageDocumentWrite({ ownerId: 'A', documentId: 'doc', generation: 'unknown', collection: 'drawings', pageKey: '1' }, [{ data: 'stroke' }]);
  assert.equal(early.status, 'blocked');
  // The document is registered and read: drawings exist on no page yet.
  f.observeDocumentCollectionSnapshot({ ownerId: 'A', documentId: 'doc', generation: 'gen', collection: 'drawings', pageKey: '' }, {});
  const sent = [];
  await f.retryDocumentWrites('A', async (entry) => { sent.push(entry); return 1; }, async () => 'A');
  assert.equal(sent.length, 1, 'sent once');
  assert.equal(sent[0].generation, 'gen');
  assert.equal(sent[0].expectedRevision, 0);
  assert.deepEqual(sent[0].rows, [{ data: 'stroke' }]);
  assert.deepEqual(f.listDocumentWrites('A'), [], 'nothing left queued');
  // A second pass has nothing to do.
  await f.retryDocumentWrites('A', async (entry) => { sent.push(entry); return 2; }, async () => 'A');
  assert.equal(sent.length, 1);
});
test('only the newest pre-registration write per page is kept, and a page the server already has becomes a conflict', async () => {
  const f = fixture();
  const s = (page) => ({ ownerId: 'A', documentId: 'doc', generation: 'unknown', collection: 'drawings', pageKey: page });
  f.stageDocumentWrite(s('1'), [{ data: 'old' }]);
  f.stageDocumentWrite(s('1'), [{ data: 'new' }]);
  f.stageDocumentWrite(s('2'), [{ data: 'p2' }]);
  // Another device already saved page 2.
  f.observeDocumentCollectionSnapshot({ ownerId: 'A', documentId: 'doc', generation: 'gen', collection: 'drawings', pageKey: '' }, { '2': 4 });
  const sent = [];
  await f.retryDocumentWrites('A', async (entry) => { sent.push(entry); return 1; }, async () => 'A');
  assert.deepEqual(sent.map(e => [e.pageKey, e.rows[0].data]), [['1', 'new']]);
  const left = f.listDocumentWrites('A');
  assert.equal(left.length, 1);
  assert.equal(left[0].pageKey, '2');
  assert.equal(left[0].status, 'conflict', 'never overwrites newer work silently');
});
test('pre-registration writes wait while the collection has not been read yet', async () => {
  const f = fixture();
  f.stageDocumentWrite({ ownerId: 'A', documentId: 'doc', generation: 'unknown', collection: 'text_notes', pageKey: '1' }, [{ c: 'x' }]);
  const sent = [];
  await f.retryDocumentWrites('A', async (entry) => { sent.push(entry); return 1; }, async () => 'A');
  assert.equal(sent.length, 0);
  assert.equal(f.listDocumentWrites('A')[0].status, 'blocked');
});

test('a newer save replaces queued saves for the same page that are not being sent yet', () => {
  const f = fixture(); f.observeDocumentCollection(scope, 3);
  f.stageDocumentWrite(scope, [{ ink: 1 }]); f.stageDocumentWrite(scope, [{ ink: 2 }]);
  const last = f.stageDocumentWrite(scope, [{ ink: 3 }]);
  const other = f.stageDocumentWrite({ ...scope, pageKey: '2' }, [{ ink: 'page 2' }]);
  const pending = f.listDocumentWrites('A');
  assert.deepEqual(pending.map(write => write.writeId), [last.writeId, other.writeId], 'one save per page');
  assert.deepEqual(pending[0].rows, [{ ink: 3 }]);
  assert.equal(pending[0].expectedRevision, 3, 'keeps the baseline of the saves it replaced');
});
test('a save already being sent is never replaced; the next one waits behind it', async () => {
  const f = fixture(); f.observeDocumentCollection(scope, 3);
  const first = f.stageDocumentWrite(scope, [{ ink: 1 }]);
  f.markDocumentWriteInFlight(first.writeId);
  f.stageDocumentWrite(scope, [{ ink: 2 }]);
  const last = f.stageDocumentWrite(scope, [{ ink: 3 }]);
  assert.deepEqual(f.listDocumentWrites('A').map(write => write.writeId), [first.writeId, last.writeId]);
  f.acknowledgeDocumentWrite(first, 4); f.releaseDocumentWriteInFlight(first.writeId);
  const [next] = f.listDocumentWrites('A');
  assert.equal(next.writeId, last.writeId); assert.equal(next.expectedRevision, 4);
  const sent = [];
  await f.retryDocumentWrites('A', async write => { sent.push(write.rows); return 5; }, async () => 'A');
  assert.deepEqual(sent, [[{ ink: 3 }]]);
  assert.equal(f.listDocumentWrites('A').length, 0);
});
test('a replay in progress keeps its write even if a new stroke is saved meanwhile', async () => {
  const f = fixture(); f.observeDocumentCollection(scope, 3);
  const first = f.stageDocumentWrite(scope, [{ ink: 1 }]);
  let resolveOwner; const ownerChecked = new Promise(resolve => { resolveOwner = resolve; });
  const sent = [];
  const replay = f.retryDocumentWrites('A', async write => { sent.push(write.writeId); return 4; }, async () => { await ownerChecked; return 'A'; });
  await new Promise(setImmediate);
  const second = f.stageDocumentWrite(scope, [{ ink: 2 }]); // arrives while the replay checks the account
  resolveOwner(); await replay;
  assert.deepEqual(sent, [first.writeId], 'the write chosen for sending was not dropped under it');
  const [left] = f.listDocumentWrites('A');
  assert.equal(left.writeId, second.writeId); assert.equal(left.expectedRevision, 4);
});
test('a failed send stays visible after newer strokes replace it', async () => {
  const f = fixture(); f.observeDocumentCollection(scope, 3);
  f.stageDocumentWrite(scope, [{ ink: 1 }]);
  await f.retryDocumentWrites('A', async () => { throw Error('offline'); }, async () => 'A');
  const replaced = f.stageDocumentWrite(scope, [{ ink: 2 }]);
  const [pending] = f.listDocumentWrites('A');
  assert.equal(pending.writeId, replaced.writeId);
  assert.equal(pending.error, 'offline');
});
test('saves from another tab are never replaced by this tab', () => {
  const data = new Map(); const tabA = fixture(data); const tabB = fixture(data);
  tabA.observeDocumentCollection(scope, 3); tabB.observeDocumentCollection(scope, 3);
  const fromA = tabA.stageDocumentWrite(scope, [{ ink: 'A' }]);
  const fromB = tabB.stageDocumentWrite(scope, [{ ink: 'B' }]);
  assert.deepEqual(tabB.listDocumentWrites('A').map(write => write.writeId), [fromA.writeId, fromB.writeId]);
});
