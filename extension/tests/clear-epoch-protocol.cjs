/* Offline protocol test: node --experimental-vm-modules extension/tests/clear-epoch-protocol.cjs
 * The VM loads the real background and LiveCollector into independent contexts.
 * Storage, tab dispatch, timers, DOM and download facilities are synthetic only.
 */
const assert = require('node:assert/strict');
const { resolveObjectURL } = require('node:buffer');
const vm = require('node:vm');
const { stripTypeScriptTypes } = require('node:module');
const { posix, resolve } = require('node:path');
const { readFileSync } = require('node:fs');
const { gunzipSync } = require('node:zlib');
const keys = [
  'extension/entrypoints/background.ts','extension/entrypoints/collector.content.ts',
  'extension/entrypoints/offscreen/main.ts',
  'extension/lib/contracts.ts','extension/lib/export-retention.ts','extension/lib/feeds.ts',
  'extension/lib/settings.ts','extension/lib/message-handler.ts','extension/lib/envelope.ts',
  'extension/lib/paced-scroll.ts','extension/lib/parser.ts','extension/lib/classifier.ts','extension/lib/status-copy.ts',
];
const sources = process.argv.includes('--stdin')
  ? Object.fromEntries(Object.entries(JSON.parse(readFileSync(0,'utf8'))).map(([k,v]) => [k,gunzipSync(Buffer.from(v,'base64')).toString('utf8')]))
  : Object.fromEntries(keys.map((k) => [k,readFileSync(resolve(__dirname,'../..',k),'utf8')]));
const compiled=Object.fromEntries(Object.entries(sources).map(([p,s]) => [p,stripTypeScriptTypes(s,{mode:'transform'})]));
const MARKER='xfi_capture_clear_pending_v1', SESSION='xfi_tab_session_v1_',
  RECOVERY='xfi_recovery_session_v1', OWNER=SESSION+'owner_', EXPORT_LEDGER='xfi_owned_exports_v1';
const ctxSender=(tabId) => ({id:'fixture',tab:{id:tabId},url:'https://x.com/home',frameId:0});
const popup={id:'fixture',url:'moz-extension://fixture/popup.html'};
const clone=structuredClone;
const tick=()=>new Promise((resolve)=>setImmediate(resolve));
const gate=()=>{let enter,leave;const arrived=new Promise((r)=>enter=r);const released=new Promise((r)=>leave=r);return {arrived,leave,async hold(){enter();await released;}};};
function makeBus({ browserName = 'firefox' } = {}) {
  const local=new Map(), sessions=new Map(), tabs=new Map(), requests=[], deliveries=[];
  let handler=null, downloadChanged=null, downloads=0, docClock=1000;
  const hooks={};
  const browserDownloads = new Map();
  const downloadPackets = new Map();
  let offscreenHandler = null;
  function asRequest(callback) {
    if (browserName !== 'chrome') return callback;
    return (message, sender) => new Promise((resolve) => {
      if (callback(message, sender, resolve) !== true) resolve(undefined);
    });
  }
  function storage(map,isLocal) {
    return {
      async get(keys) {
        const list=keys===null?[...map.keys()]:Array.isArray(keys)?keys:[keys];
        return Object.fromEntries(list.filter((k)=>map.has(k)).map((k)=>[k,clone(map.get(k))]));
      },
      async set(values) {
        if (isLocal) await hooks.beforeLocalSet?.(values);
        const changes={};
        for(const [k,v] of Object.entries(values)){
          changes[k]={oldValue:clone(map.get(k)),newValue:clone(v)};map.set(k,clone(v));
        }
        if(isLocal) for(const t of tabs.values()) if(!t.blockEvents) for(const cb of t.listeners) cb(clone(changes),'local');
      },
      async remove(keys) { for(const k of Array.isArray(keys)?keys:[keys])map.delete(k); },
    };
  }
  const common={local:storage(local,true),session:storage(sessions,false)};
  function globals(originBrowser,extra={}) {
    const base={TextEncoder,TextDecoder,Uint8Array,Blob,structuredClone,URL,crypto,setTimeout,clearTimeout,defineBackground:f=>{f();return f;},defineContentScript:v=>v,...extra};
    async function load(entry) {
      const context=vm.createContext(base),modules=new Map();
      function module(id) {
        if(modules.has(id))return modules.get(id);
        const x=id==='wxt/browser'
          ? new vm.SyntheticModule(['browser'],function(){this.setExport('browser',originBrowser);},{context,identifier:id})
          : new vm.SourceTextModule(compiled[id],{context,identifier:id,initializeImportMeta(meta){meta.env={BROWSER:browserName};}});
        modules.set(id,x);return x;
      }
      const x=module(entry);
      await x.link((specifier,from)=>module(specifier==='wxt/browser'?specifier:posix.normalize(posix.join(posix.dirname(from.identifier),specifier+'.ts'))));
      await x.evaluate();return x.namespace;
    }
    return load;
  }
  async function boot() {
    const api={
      runtime:{id:'fixture',getURL:(p)=>'moz-extension://fixture'+p,
        onMessage:{addListener:(callback)=>{handler=asRequest(callback);}},
        sendMessage:(message)=>offscreenHandler?.(message, {id:'fixture'}),
      },
      storage:common,
      tabs:{
        async query(options) { return [...tabs.values()].filter((tab)=>!options.url||tab.isX).map((tab)=>({id:tab.id,url:tab.isX?'https://x.com/home':'https://example.test/'})); },
        async sendMessage(id,cmd,options) {
          deliveries.push([id,clone(cmd),options]);
          const t=tabs.get(id);
          if(!t||(!t.page&&!t.dispatch)||t.noAck) throw Error('fixture no receiver');
          if(t.dispatch){if(cmd.type==='XFI_INVALIDATE_CAPTURE') assert.equal(options.frameId,0); return t.dispatch(cmd);}
          if(cmd.type==='XFI_INVALIDATE_CAPTURE') { assert.equal(options.frameId,0);return t.page.invalidateCapture(cmd.clearEpoch); }
          throw Error('unexpected tab command '+cmd.type);
        },
      },
      downloads: {
        onChanged: { addListener(callback) { downloadChanged = callback; } },
        async download({ url, filename }) {
          downloads += 1;
          if (!hooks.acceptDownload) throw Error('unexpected synthetic download');
          const item = { id: downloads, url, filename: `/Downloads/${filename}`, state: 'in_progress' };
          const blob = resolveObjectURL(url);
          if (blob) downloadPackets.set(item.id, JSON.parse(await blob.text()));
          await hooks.beforeDownloadVisible?.(item);
          browserDownloads.set(item.id, item);
          await hooks.afterDownload?.(item);
          return item.id;
        },
        async search(query) {
          const { id, url } = query;
          await hooks.beforeDownloadSearch?.(query);
          const items = [...browserDownloads.values()].filter((item) => item.id === id || item.url === url).map((item) => clone(item));
          await hooks.afterDownloadSearch?.(query, items);
          return items;
        },
      },
    };
    const chrome = {
      runtime: { getContexts: async () => offscreenHandler ? [{}] : [] },
      offscreen: { createDocument: async () => {
        const offscreen = globals({ runtime: { id: 'fixture', onMessage: { addListener: (callback) => {
          offscreenHandler = asRequest(callback);
        } } } });
        await offscreen('extension/entrypoints/offscreen/main.ts');
      } },
    };
    const load=globals(api, { chrome });await load('extension/entrypoints/background.ts');await tick();
  }
  async function newPage(id,{blockEvents=false,holdDigest=null,entrypoint=false}={}) {
    const t={id,isX:true,blockEvents,noAck:false,listeners:[],page:null,dispatch:null,fire:null,observers:[]};
    tabs.set(id,t);
    const api={storage:{...common,
      local:{...common.local,async get(keys){await hooks.beforeTabLocalGet?.(id,keys);return common.local.get(keys);}},
      onChanged:{addListener:(cb)=>t.listeners.push(cb)}},runtime:{id:'fixture',
      onMessage:{addListener:(callback)=>{t.dispatch=(message)=>new Promise((resolve,reject)=>{
        if(callback(message,{id:'fixture'},resolve)!==true) reject(Error('fixture command had no listener response'));
      });}},
      async sendMessage(message) {
        requests.push([id,clone(message)]);
        await hooks.before?.(id,message);
        const reply=await handler(message,ctxSender(id));
        await hooks.after?.(id,message,reply);
        return reply;
      },
    }};
    function makeElement() {
      return {hidden:false, dataset:{}, parentElement:null, append(...nodes){for(const node of nodes)node.parentElement=this;},
        attachShadow:()=>makeElement(), setAttribute(){}, remove(){}};
    }
    const doc={visibilityState:'visible',addEventListener(){},removeEventListener(){},
      querySelector(){return null;},querySelectorAll(){return [];},body:makeElement(),
      createElement:makeElement,documentElement:makeElement()};
    let timer=0;
    class Observer{constructor(){this.disconnected=false;t.observers.push(this);}disconnect(){this.disconnected=true;}observe(){}}
    // No DOM traversal, scrolling or real timers in these isolated contexts.
    const events=new Map();
    const w={addEventListener(name,listener,options){
        if(!events.has(name)) events.set(name,[]);
        events.get(name).push({listener,once:options?.once===true});
      },
      removeEventListener(){},requestAnimationFrame(){return ++timer;},cancelAnimationFrame(){},
      setTimeout(){return ++timer;},clearTimeout(){},setInterval(){return ++timer;},clearInterval(){}};
    t.fire=(name,event)=>{const callbacks=events.get(name)||[];events.set(name,callbacks.filter(({once})=>!once));
      for(const {listener} of callbacks) listener(event);
    };
    w.top=w;
    const c=holdDigest?{randomUUID:()=>crypto.randomUUID(),subtle:{async digest(...args){await holdDigest.hold();return crypto.subtle.digest(...args);}}}:crypto;
    const load=globals(api,{window:w,document:doc,location:new URL('https://x.com/home'),performance:{timeOrigin:++docClock,now:()=>0},crypto:c,IntersectionObserver:Observer,MutationObserver:Observer});
    const mod=await load('extension/entrypoints/collector.content.ts');
    if(entrypoint) mod.default.main();
    else t.page=new mod.LiveCollector();
    return t;
  }
  async function startWith(t,sentinel) {
    await t.page.ready();
    const result=await t.page.start();assert.equal(result.ok,true,result.error);
    t.page.observations=[{observation_id:sentinel,session_id:t.page.sessionId,visible_text:sentinel,promotion:{status:'organic'}}];
    t.page.promotionCounts={organic:1,promoted:0,ambiguous:0};
    assert.equal(await t.page.persist(),true);
    return t.page.sessionId;
  }
  function clear(){return handler({type:'XFI_CLEAR_LOCAL_DATA'},popup);}
  return {local,sessions,tabs,requests,deliveries,hooks,browserDownloads,downloadPackets,boot,newPage,startWith,clear,
    send:(m,s=popup)=>handler(m,s),downloadCount:()=>downloads,
    emitDownload:(id,state)=>downloadChanged({ id, state: { current: state } }),
  };
}
function empty(page) {
  assert.equal(page.status().observationCount,0);assert.equal(page.status().state,'ARMED');
  assert.equal(page.committedSnapshot,null);assert.equal(page.exportSnapshot,null);assert.equal(page.queuedSnapshot,null);
  assert.equal(page.observations.length,0);assert.equal(page.events.length,0);assert.equal(page.sessionId,null);
  assert.equal(page.durationTimer,null);assert.equal(page.intersectionObserver,null);assert.equal(page.mutationObserver,null);
  assert.equal(page.recentPartIdentities.size,0);assert.equal(page.writeWaiters.length,0);
}
async function stoppedChromiumCapture() {
  const bus = makeBus({ browserName: 'chrome' });
  bus.hooks.acceptDownload = true;
  await bus.boot();
  const tab = await bus.newPage(7);
  tab.dispatch = (command) => {
    if (command.type === 'XFI_EXPORT') return tab.page.exportPacket();
    if (command.type === 'XFI_EXPORT_CHUNK') return tab.page.exportChunk(command.exportId, command.index);
    if (command.type === 'XFI_EXPORT_RELEASE') return tab.page.releaseExport(command.exportId);
    if (command.type === 'XFI_INVALIDATE_CAPTURE') return tab.page.invalidateCapture(command.clearEpoch);
    throw Error(`Unexpected synthetic command ${command.type}`);
  };
  await bus.startWith(tab, 'synthetic-retry-observation');
  assert.equal((await tab.page.stop()).ok, true);
  return { bus, tab };
}

function assertFreshCapture(bus, freshSessionId, oldSessionId, verified) {
  const fresh = bus.local.get(RECOVERY).snapshot;
  assert.equal(fresh.sessionId, freshSessionId);
  assert.deepEqual(fresh.observations.map((post) => post.observation_id), ['fresh-after-clear']);
  assert.equal(bus.sessions.get(SESSION+'7').sessionId, freshSessionId);
  assert.equal(JSON.stringify([...bus.sessions.values()]).includes(oldSessionId), false);
  const records = Object.values(bus.local.get('xfi_verified_exports_v1'));
  assert.equal(records.length, 1);
  assert.equal(records[0].sessionId, freshSessionId);
  assert.equal(records[0].downloadId, 2);
  assert.equal(records[0].sequence, verified.sequence);
  assert.equal(records[0].filename, verified.filename);
  assert.equal(bus.local.get('xfi_last_export_v1').sessionId, freshSessionId);
  const ledger = bus.local.get(EXPORT_LEDGER);
  assert.deepEqual(ledger.items.map(({ id, sequence }) => [id, sequence]).sort(), [[1, 1], [2, 2]]);
  assert.equal(ledger.items.find((item) => item.id === 1).retryKey, undefined);
  assert.equal(JSON.stringify(ledger).includes(oldSessionId), false);
  const packet = bus.downloadPackets.get(2);
  assert.equal(packet.session.session_id, freshSessionId);
  assert.deepEqual(packet.observations.map((post) => post.observation_id), ['fresh-after-clear']);
}

const cases=[
 ['Chromium uses current history after late download callbacks, preserving Clear and the fresh export', async () => {
   const { bus, tab } = await stoppedChromiumCapture();
   const oldSessionId = tab.page.status().sessionId;
   const lateDispatch = gate();
   bus.hooks.afterDownload = async (item) => { if (item.id === 1) await lateDispatch.hold(); };
   const old = bus.send({ type: 'XFI_SAVE_EXPORT', tabId: 7 });
   await lateDispatch.arrived;
   assert.equal((await bus.clear()).ok, true);
   await bus.boot();
   const freshSessionId = await bus.startWith(tab, 'fresh-after-clear');
   assert.equal((await tab.page.stop()).ok, true);
   const firstFreshPoll = gate();
   bus.hooks.afterDownloadSearch = async ({ id }, items) => {
     if (id !== 2 || items[0]?.state !== 'in_progress') return;
     bus.hooks.afterDownloadSearch = null;
     await firstFreshPoll.hold();
   };
   const fresh = bus.send({ type: 'XFI_SAVE_EXPORT', tabId: 7, clearEpoch: 1 });
   await firstFreshPoll.arrived;
   bus.browserDownloads.get(1).state = 'complete';
   bus.browserDownloads.get(2).state = 'complete';
   bus.emitDownload(1, 'complete');
   bus.emitDownload(1, 'complete');
   // A delayed notification from before the transfer was resumed contradicts
   // current browser history. It must only prompt another history check.
   bus.emitDownload(2, 'interrupted');
   firstFreshPoll.leave();
   lateDispatch.leave();
   const verified = await fresh;
   assert.equal((await old).error, 'CAPTURE_CLEAR_PENDING');
   assert.equal(verified.ok, true, verified.error);
   assert.equal(verified.sequence, 2);
   assertFreshCapture(bus, freshSessionId, oldSessionId, verified);
   const identity = clone(bus.local.get('xfi_last_export_v1'));
   bus.emitDownload(1, 'complete');
   bus.emitDownload(2, 'complete');
   bus.emitDownload(2, 'complete');
   await bus.send({ type: 'XFI_GET_OVERVIEW' });
   const duplicate = await bus.send({ type: 'XFI_EXPORT_SAVED_SESSION', clearEpoch: 1 });
   assert.equal(duplicate.alreadyExported, true);
   assert.equal(duplicate.filename, verified.filename);
   assert.equal(duplicate.sequence, verified.sequence);
   assert.deepEqual(bus.local.get('xfi_last_export_v1'), identity);
   assert.equal(bus.downloadCount(), 2);
   assertFreshCapture(bus, freshSessionId, oldSessionId, verified);
 }],
 ['Chromium Clear releases the launch slot before an old browser dispatch becomes visible', async () => {
   const { bus, tab } = await stoppedChromiumCapture();
   const oldSessionId = tab.page.status().sessionId;
   const lateHistory = gate();
   const lateDispatch = gate();
   bus.hooks.beforeDownloadVisible = async (item) => { if (item.id === 1) await lateHistory.hold(); };
   bus.hooks.afterDownload = async (item) => {
     item.state = 'complete';
     if (item.id === 1) await lateDispatch.hold();
   };
   const old = bus.send({ type: 'XFI_SAVE_EXPORT', tabId: 7 });
   await lateHistory.arrived;
   try {
     assert.equal((await bus.clear()).ok, true);
     await bus.boot();
     assert.equal(bus.browserDownloads.has(1), false);
     const freshSessionId = await bus.startWith(tab, 'fresh-after-clear');
     assert.equal((await tab.page.stop()).ok, true);
     const verified = await bus.send({ type: 'XFI_SAVE_EXPORT', tabId: 7, clearEpoch: 1 });
     assert.equal(verified.ok, true, verified.error);
     assert.equal(verified.sequence, 2);

     lateHistory.leave();
     await lateDispatch.arrived;
     // The new worker handles completion before the original API call returns.
     bus.emitDownload(1, 'complete');
     bus.emitDownload(1, 'complete');
     await bus.send({ type: 'XFI_GET_OVERVIEW' });
     assert.equal(bus.browserDownloads.get(1).state, 'complete');
     assert.equal(bus.downloadCount(), 2);
     assertFreshCapture(bus, freshSessionId, oldSessionId, verified);
     lateDispatch.leave();
     assert.equal((await old).error, 'CAPTURE_CLEAR_PENDING');
     assertFreshCapture(bus, freshSessionId, oldSessionId, verified);
   } finally {
     lateHistory.leave();
     lateDispatch.leave();
     await old;
   }
 }],
 ['Chromium retry verifies the original browser download after the background is recreated', async () => {
   const { bus } = await stoppedChromiumCapture();
   bus.hooks.beforeDownloadSearch = async () => {
     bus.hooks.beforeDownloadSearch = null;
     throw Error('Synthetic browser verification failure');
   };
   const command = { type: 'XFI_SAVE_EXPORT', tabId: 7 };
   const first = await bus.send(command);
   assert.equal(first.ok, false);
   assert.equal(first.retryable, true);
   assert.equal(bus.local.has('xfi_last_export_v1'), false);
   const download = bus.browserDownloads.get(1);
   assert.ok(download);
   download.state = 'complete';
   bus.hooks.afterDownload = (item) => { item.state = 'complete'; };

   await bus.boot();
   const retry = await bus.send(command);
   assert.equal(bus.downloadCount(), 1, 'Retry must not dispatch a second browser download');
   assert.equal(retry.ok, true, retry.error);
   assert.equal(retry.alreadyExported, true);
   assert.equal(retry.sequence, 1);
   assert.equal(retry.observationCount, 1);
   assert.equal(retry.filename, download.filename.split('/').at(-1));
 }],
 ['Chromium can reconnect a launch that finished before its download ID was written, then Clear drops the link', async () => {
   const { bus } = await stoppedChromiumCapture();
   const command = { type: 'XFI_SAVE_EXPORT', tabId: 7 };
   bus.hooks.beforeLocalSet = async (values) => {
     const ledger = values[EXPORT_LEDGER];
     if (ledger?.items.some(({ id }) => id === 1) && !ledger.launch) {
       throw Error('Synthetic download ID write failure');
     }
   };
   bus.hooks.beforeDownloadSearch = async () => { throw Error('Synthetic browser verification failure'); };
   assert.equal((await bus.send(command)).retryable, true);
   assert.equal(bus.local.get(EXPORT_LEDGER).launch.sequence, 1);
   assert.equal(bus.local.get(EXPORT_LEDGER).items.length, 0);
   assert.equal(bus.downloadCount(), 1);
   bus.hooks.beforeLocalSet = null;
   bus.hooks.beforeDownloadSearch = null;
   bus.browserDownloads.get(1).state = 'complete';

   // The tab is gone, so Retry uses the persistent recovered capture entry point.
   bus.tabs.delete(7);
   await bus.boot();
   const retry = await bus.send({ type: 'XFI_EXPORT_SAVED_SESSION' });
   assert.equal(retry.ok, true, retry.error);
   assert.equal(retry.sequence, 1);
   assert.equal(bus.downloadCount(), 1);
   assert.equal(bus.local.get(EXPORT_LEDGER).launch, undefined);
   assert.ok(bus.local.get(EXPORT_LEDGER).items[0].retryKey);
   assert.equal((await bus.clear()).ok, true);
   await bus.boot();
   const overview = await bus.send({type:'XFI_GET_OVERVIEW'});
   assert.equal(overview.recovery, null);
   assert.equal(overview.lastExport, null);
   assert.equal(overview.clearEpoch, 1);
   assert.equal(bus.local.get(EXPORT_LEDGER).items[0].retryKey, undefined);
   assert.equal(bus.browserDownloads.get(1).state, 'complete');
   assert.equal((await bus.send({ type: 'XFI_EXPORT_SAVED_SESSION', clearEpoch: 1 })).error, 'NO_SAVED_SESSION');
   assert.equal(bus.downloadCount(), 1);
 }],
 ['Chromium allows a new save when browser history confirms interruption and permits an explicit copy', async () => {
   const { bus } = await stoppedChromiumCapture();
   const command = { type: 'XFI_SAVE_EXPORT', tabId: 7 };
   bus.hooks.afterDownload = (item) => { item.state = 'interrupted'; };
   const failed = await bus.send(command);
   assert.equal(failed.ok, false);
   assert.equal(failed.error, 'DOWNLOAD_INTERRUPTED');
   assert.equal(failed.retryable, true);
   assert.equal(bus.local.has('xfi_last_export_v1'), false);

   await bus.boot();
   bus.hooks.afterDownload = (item) => { item.state = 'complete'; };
   const retry = await bus.send(command);
   assert.equal(retry.ok, true, retry.error);
   assert.equal(retry.sequence, 2);
   assert.equal(bus.downloadCount(), 2);
   const duplicate = await bus.send(command);
   assert.equal(duplicate.alreadyExported, true);
   assert.equal(bus.downloadCount(), 2);
   const copy = await bus.send({ ...command, forceCopy: true });
   assert.equal(copy.ok, true, copy.error);
   assert.equal(copy.sequence, 3);
   assert.equal(bus.downloadCount(), 3);
 }],
 ['Chromium Clear fences a reserved export before browser dispatch', async () => {
   const { bus } = await stoppedChromiumCapture();
   const reservation = gate();
   bus.hooks.beforeLocalSet = async (values) => {
     if (values[EXPORT_LEDGER]?.launch) await reservation.hold();
   };
   const exporting = bus.send({ type: 'XFI_SAVE_EXPORT', tabId: 7 });
   await reservation.arrived;
   const clearing = bus.clear();
   await tick();
   reservation.leave();
   const blocked = await exporting;
   assert.equal(blocked.ok, false);
   assert.equal(blocked.error, 'CAPTURE_CLEAR_PENDING');
   assert.equal((await clearing).ok, true);
   assert.equal(bus.downloadCount(), 0);
   assert.equal(bus.local.get(EXPORT_LEDGER).launch, undefined);
   await bus.boot();
   const overview = await bus.send({ type: 'XFI_GET_OVERVIEW' });
   assert.equal(overview.recovery, null);
   assert.equal(overview.clearEpoch, 1);
 }],
 ['Two current collectors scrub retained packets and acknowledged storage; no stale manual download',async()=>{
   const b=makeBus();await b.boot();const a=await b.newPage(7),z=await b.newPage(12);
   await b.startWith(a,'fixture-A');await b.startWith(z,'fixture-Z');
   const exA=await a.page.exportPacket(),exZ=await z.page.exportPacket();assert.equal(exA.ok,true);assert.equal(exZ.ok,true);
   const cl=await b.clear();assert.equal(cl.ok,true,cl.error);
   empty(a.page);empty(z.page);assert.equal(a.page.exportChunk(exA.export.id,0).ok,false);assert.equal(z.page.exportChunk(exZ.export.id,0).ok,false);
   assert.equal(b.sessions.size,0);assert.equal(b.local.has(RECOVERY),false);
   assert.deepEqual(b.local.get(MARKER),{epoch:1,phase:'ready',pendingTabs:[]});
   assert.deepEqual(b.deliveries.map(d=>d[0]).sort((a,b)=>a-b),[7,12]);
   const old=await b.send({type:'XFI_SAVE_EXPORT',tabId:12,clearEpoch:0});assert.equal(old.error,'CAPTURE_EPOCH_CHANGED');
   const fresh=await b.send({type:'XFI_SAVE_EXPORT',tabId:12,clearEpoch:1});assert.equal(fresh.error,'NOTHING_TO_EXPORT');assert.equal(b.downloadCount(),0);
 }],
 ['Concurrent explicit same-document Start claims once; stale old epoch write and old timer cannot affect fresh session; same-epoch reload restores',async()=>{
   const b=makeBus();await b.boot();const a=await b.newPage(7),z=await b.newPage(12);
   const oldId=await b.startWith(a,'old-A'),oldZ=await b.startWith(z,'old-Z');const old=clone(a.page.committedSnapshot);
   assert.equal((await b.clear()).ok,true);
   const p=gate();b.hooks.after=async (id,m)=>{if(id===7&&m.type==='XFI_SESSION_READ'&&m.claimEmpty)await p.hold();};
   const first=a.page.start();await p.arrived;
   assert.equal((await a.page.start()).error,'START_PENDING');p.leave();assert.equal((await first).ok,true);delete b.hooks.after;
   const freshId=a.page.sessionId;assert.notEqual(freshId,oldId);
   a.page.observations=[{observation_id:'fresh-A',session_id:freshId,visible_text:'fresh-A',promotion:{status:'organic'}}];await a.page.persist();
   const zId=await b.startWith(z,'fresh-Z');assert.notEqual(zId,oldZ);
   assert.equal(b.requests.filter(([id,m])=>id===7&&m.claimEmpty).length,1);
   const late=await b.send({type:'XFI_SESSION_WRITE',clientId:a.page.clientId,clearEpoch:0,snapshot:{...old,revision:9999}},ctxSender(7));
   assert.equal(late.error,'CAPTURE_EPOCH_CHANGED');assert.equal(b.sessions.get(SESSION+'7').sessionId,freshId);
   assert.equal(a.page.expireDuration(0,oldId).ok,false);
   assert.equal((await a.page.start({clearEpoch:0})).ok,false);
   const reloaded=await b.newPage(7);await reloaded.page.ready();
   assert.equal(reloaded.page.status().sessionId,freshId);assert.equal(reloaded.page.status().observationCount,1);
   assert.equal(reloaded.page.observations[0].visible_text,'fresh-A');
 }],
 ['Delayed persistence ACK cannot restore old payload or settle a new epoch write',async()=>{
   const b=makeBus();await b.boot();const a=await b.newPage(7),z=await b.newPage(12);
   const old=await b.startWith(a,'old-A');await b.startWith(z,'old-Z');
   const oldAck=gate(),newAck=gate();let holdNew=false;
   b.hooks.after=async(id,m)=>{if(id!==7||m.type!=='XFI_SESSION_WRITE')return;if(m.snapshot.sessionId===old) await oldAck.hold();else if(holdNew)await newAck.hold();};
   a.page.observations.push({observation_id:'delayed',session_id:old,promotion:{status:'organic'}});
   const writing=a.page.persist();await oldAck.arrived;
   assert.equal((await b.clear()).ok,true);assert.equal(await writing,false);empty(a.page);
   holdNew=true;const restarting=a.page.start();await newAck.arrived;
   const current=a.page.sessionId;assert.notEqual(current,old);assert.equal(a.page.sendingSnapshot,true);
   oldAck.leave();await tick();assert.equal(a.page.sendingSnapshot,true);assert.equal(a.page.committedSnapshot,null);
   newAck.leave();assert.equal((await restarting).ok,true);assert.equal(a.page.committedSnapshot.sessionId,current);
 }],
 ['Clear ACK before ready fences a delayed restore from an old document',async()=>{
   const b=makeBus();await b.boot();const a=await b.newPage(7);await b.startWith(a,'prior');
   const old=gate();b.hooks.after=async(id,m,reply)=>{if(id===7&&m.type==='XFI_SESSION_READ'&&reply.snapshot)await old.hold();};
   const reloaded=await b.newPage(7);await old.arrived;
   assert.equal((await b.clear()).ok,true);empty(reloaded.page);
   old.leave();await reloaded.page.ready();empty(reloaded.page);
   assert.equal((await reloaded.page.start()).ok,true);assert.equal(reloaded.page.status().observationCount,0);
 }],
 ['Delayed envelope digest cannot restore old chunk state',async()=>{
   const b=makeBus();await b.boot();const digest=gate();const a=await b.newPage(7,{holdDigest:digest});
   await b.startWith(a,'old-packet');const exporting=a.page.exportPacket();await digest.arrived;
   assert.equal((await b.clear()).ok,true);empty(a.page);digest.leave();
   assert.equal((await exporting).ok,false);assert.equal(a.page.exportSnapshot,null);
 }],
 ['Missing live ACK persists unresolved tab through background restart; Retry after acknowledgment works',async()=>{
   const b=makeBus();await b.boot();const a=await b.newPage(7),z=await b.newPage(12);
   await b.startWith(a,'old-A');await b.startWith(z,'old-Z');z.noAck=true;z.blockEvents=true;
   assert.equal((await b.clear()).error,'COLLECTOR_CLEAR_ACK_PENDING');empty(a.page);
   assert.equal(z.page.observations.length,1);assert.deepEqual(b.local.get(MARKER),{epoch:1,phase:'clearing',pendingTabs:[12]});
   assert.equal(b.local.has(RECOVERY),false);assert.equal(b.sessions.size,0);await b.boot();
   assert.equal((await a.page.start()).ok,false);assert.equal((await b.send({type:'XFI_EXPORT_SAVED_SESSION'})).error,'CAPTURE_CLEAR_PENDING');
   z.noAck=false;z.blockEvents=false;assert.equal((await b.clear()).ok,true);empty(z.page);
   assert.equal((await z.page.start()).ok,true);
   assert.deepEqual(b.local.get(MARKER),{epoch:1,phase:'ready',pendingTabs:[]});
 }],
 ['Unacknowledged tab proven closed resolves Retry after background recreation',async()=>{
   const b=makeBus();await b.boot();const a=await b.newPage(7);await b.startWith(a,'fixture');
   a.noAck=true;a.blockEvents=true;assert.equal((await b.clear()).ok,false);b.tabs.delete(7);await b.boot();
   assert.equal((await b.clear()).ok,true);
   assert.deepEqual(b.local.get(MARKER),{epoch:1,phase:'ready',pendingTabs:[]});assert.equal(b.downloadCount(),0);
 }],
 ['A dormant previous document that missed Clear reconciles on simulated pageshow before it can show old counts or start again',async()=>{
   const b=makeBus();await b.boot();const seed=await b.newPage(7);const oldId=await b.startWith(seed,'dormant-old');
   const dormant=await b.newPage(7,{entrypoint:true});
   const before=await dormant.dispatch({type:'XFI_STATUS'});
   assert.equal(before.ok,true);assert.equal(before.status.sessionId,oldId);assert.equal(before.status.observationCount,1);
   dormant.fire('pagehide',{persisted:true});dormant.blockEvents=true;
   const current=await b.newPage(7,{entrypoint:true});await current.dispatch({type:'XFI_STATUS'});
   assert.equal((await b.clear()).ok,true);
   assert.equal(b.sessions.has(SESSION+'7'),false);
   assert.deepEqual(b.deliveries.filter(([id,m])=>id===7&&m.type==='XFI_INVALIDATE_CAPTURE').map(([,m])=>m.clearEpoch),[1]);
   b.tabs.set(7,dormant);dormant.fire('pageshow',{persisted:true});await tick();
   const returned=await dormant.dispatch({type:'XFI_STATUS'});
   assert.equal(returned.ok,true);assert.equal(returned.status.observationCount,0);assert.equal(returned.status.sessionId,null);
   const next=await dormant.dispatch({type:'XFI_START',clearEpoch:1});
   assert.equal(next.ok,true,next.error);assert.notEqual(next.status.sessionId,oldId);
   assert.equal(next.status.observationCount,0);assert.equal(b.sessions.get(SESSION+'7').observations.length,0);
 }],
 ['Acknowledged Clear releases actual listener Status and fresh Start before a revoked restore response can settle',async()=>{
   const b=makeBus();await b.boot();const seed=await b.newPage(7);const oldId=await b.startWith(seed,'revoked-old-record');
   const other=await b.newPage(12,{entrypoint:true});
   assert.equal((await other.dispatch({type:'XFI_START',clearEpoch:0})).ok,true);
   const old=gate();
   b.hooks.after=async(id,m,reply)=>{if(id===7&&m.type==='XFI_SESSION_READ'&&!m.claimEmpty&&reply.snapshot)await old.hold();};
   const tab=await b.newPage(7,{entrypoint:true,blockEvents:true});await old.arrived;
   const staleStart=tab.dispatch({type:'XFI_START',clearEpoch:0});
   try {
     const cleared=await b.clear();assert.equal(cleared.ok,true,cleared.error);
     assert.deepEqual(b.local.get(MARKER),{epoch:1,phase:'ready',pendingTabs:[]});
     assert.equal(b.sessions.has(SESSION+'7'),false);assert.equal(b.sessions.has(SESSION+'12'),false);
     assert.deepEqual(b.deliveries.filter(([,m])=>m.type==='XFI_INVALIDATE_CAPTURE').map(([id])=>id).sort((a,z)=>a-z),[7,12]);
     const post=await Promise.race([
       Promise.all([staleStart,tab.dispatch({type:'XFI_STATUS'}),tab.dispatch({type:'XFI_START',clearEpoch:1})]),
       tick().then(()=>null),
     ]);
     assert.ok(post,'actual runtime Status/Start still waiting for the pre-Clear restore after acknowledged Clear');
     const [stale,status,fresh]=post;
     assert.equal(stale.ok,false);assert.equal(status.ok,true);assert.equal(status.status.observationCount,0);
     assert.equal(fresh.ok,true,fresh.error);assert.notEqual(fresh.status.sessionId,oldId);
     assert.equal(b.requests.filter(([id,m])=>id===7&&m.claimEmpty&&m.clearEpoch===1).length,1);
     assert.equal(b.sessions.get(SESSION+'7').observations.length,0);
     old.leave();await tick();
     const after=await tab.dispatch({type:'XFI_STATUS'});
     assert.equal(after.ok,true);assert.equal(after.status.sessionId,fresh.status.sessionId);
     assert.equal(after.status.observationCount,0);assert.equal(b.downloadCount(),0);
   } finally { old.leave(); }
 }],
 ['A revoked initial marker read cannot issue a new-epoch restore or change a fresh capture when it returns',async()=>{
   const b=makeBus();await b.boot();const seed=await b.newPage(7);const oldId=await b.startWith(seed,'pre-clear-ghost');
   const initial=gate();let hold=true;
   b.hooks.beforeTabLocalGet=async(id,keys)=>{
     if(id===7&&keys===MARKER&&hold){hold=false;await initial.hold();}
   };
   const tab=await b.newPage(7,{entrypoint:true,blockEvents:true});await initial.arrived;
   try {
     assert.equal((await b.clear()).ok,true);
     const fresh=await Promise.race([tab.dispatch({type:'XFI_START',clearEpoch:1}),tick().then(()=>null)]);
     assert.equal(fresh?.ok,true,fresh?.error||'fresh Start waited on revoked initial marker read');
     assert.notEqual(fresh.status.sessionId,oldId);
     const claim=b.requests.find(([id,m])=>id===7&&m.claimEmpty&&m.clearEpoch===1)[1];
     initial.leave();await tick();
     assert.equal(b.requests.some(([id,m])=>id===7&&m.clientId===claim.clientId&&m.type==='XFI_SESSION_READ'&&!m.claimEmpty),false,
       'invalidated initial restore attempted to take fresh ownership');
     const status=await tab.dispatch({type:'XFI_STATUS'});
     assert.equal(status.ok,true);assert.equal(status.status.sessionId,fresh.status.sessionId);assert.equal(status.status.observationCount,0);
     assert.equal(b.sessions.get(SESSION+'7').sessionId,fresh.status.sessionId);
   } finally {initial.leave();}
 }],
 ['A late error from the revoked initial marker read does not detach the fresh capture',async()=>{
   const b=makeBus();await b.boot();const seed=await b.newPage(7);await b.startWith(seed,'pre-clear-ghost');
   const initial=gate();let hold=true;
   b.hooks.beforeTabLocalGet=async(id,keys)=>{
     if(id===7&&keys===MARKER&&hold){hold=false;await initial.hold();throw Error('fixture old marker read failed');}
   };
   const tab=await b.newPage(7,{entrypoint:true,blockEvents:true});await initial.arrived;
   try {
     assert.equal((await b.clear()).ok,true);
     const fresh=await Promise.race([tab.dispatch({type:'XFI_START',clearEpoch:1}),tick().then(()=>null)]);
     assert.equal(fresh?.ok,true,fresh?.error||'fresh Start waited on revoked initial marker read');
     const attached=tab.observers.filter((o)=>!o.disconnected);assert.ok(attached.length>0,'fresh capture attached no observers');
     initial.leave();await tick();
     assert.ok(attached.every((o)=>!o.disconnected),'revoked marker read detached the fresh capture');
     const status=await tab.dispatch({type:'XFI_STATUS'});
     assert.equal(status.ok,true);assert.equal(status.status.state,'CAPTURING');
     assert.equal(status.status.sessionId,fresh.status.sessionId);assert.equal(status.status.observationCount,0);
   } finally {initial.leave();}
 }],
];
const selector = process.argv.find((arg) => arg.startsWith('--case='))?.slice('--case='.length);
const selected = selector ? cases.filter(([name]) => name.includes(selector)) : cases;
if (selected.length === 0) throw Error('No synthetic cases matched the selector');
(async()=>{let n=0;for(const [name,run] of selected){const timeout=setTimeout(()=>{console.error('TIMEOUT',name);process.exit(1);},3500);try{await run();n++;console.log('PASS',name);}catch(e){console.error('FAIL',name);console.error(e);process.exitCode=1;break;}finally{clearTimeout(timeout);}}console.log(n+'/'+selected.length+' synthetic protocol tests passed');})();
