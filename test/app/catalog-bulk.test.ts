import { expect,test } from 'bun:test';
import { mkdirSync,mkdtempSync,realpathSync,rmSync,writeFileSync } from 'node:fs';
import { createCatalogBulk } from '../../src/app/catalog-bulk';
import { createCatalogUpdates } from '../../src/app/catalog-updates';
import { AppStore } from '../../src/app/store';
import { AppError } from '../../src/app/types';
import { supportedCatalogIds } from '../../src/app/catalog-types';
import type { CatalogEntry,CatalogCheck,CatalogId } from '../../src/app/catalog-types';
import { parseCommand } from '../../src/app/validation';

test('batch planning omits unsupported installed entries and old ready batches cannot execute them',async()=>{
  const f=fixture();try{
    const first=f.entries[0];if(!first)throw new Error('missing entry');
    f.entries.push({...first,id:'qwen'});
    await f.bulk.plan(true);expect(f.checks).not.toContain('qwen');
    const batch=f.bulk.snapshot(),item=batch?.items[0];if(!batch||!item)throw new Error('missing batch');
    f.store.putCatalogBulk({...batch,items:[{...item,catalogId:'qwen'}]});
    const restored=createCatalogBulk(f.options);
    expect(()=>restored.confirm(batch.id,batch.revision)).toThrow('cli_not_supported');
    expect(f.executions).toEqual([]);expect(f.store.catalogBulk()?.items[0]?.catalogId).toBe('qwen');
  }finally{f.close();}
});

function fixture(ids:readonly CatalogId[]=['codex','claude','gjc']){
  const directory=realpathSync(mkdtempSync('/tmp/catalog-bulk-')),store=new AppStore(directory);
  for(const id of ids){mkdirSync(directory+'/'+id+'/bin',{recursive:true});writeFileSync(directory+'/'+id+'/bin/'+id,'#!/bin/sh\necho 1.0.0\n',{mode:0o755});}
  const entries:CatalogEntry[]=ids.map(id=>({id,name:id,
    description:{ko:'',en:''},executable:id,sourceUrl:'https://example.test',method:'script',availability:'installable',reason:null,
    lastCheck:{status:id==='gjc'?'unsupported':'available',latestVersion:id==='gjc'?null:'2.0.0',checkedAt:1,failure:id==='gjc'?'manual_update_required':null},
    installed:{path:directory+'/'+id+'/bin/'+id,version:'1.0.0',managed:true}}));
  const executions:string[]=[],policies:string[]=[];
  let fail=false,hold=false,sibling:'fingerprint'|'binding'|null=null;
  const claude={fingerprint:'a'.repeat(64),target:directory+'/claude'};
  const entered=Promise.withResolvers<void>(),release=Promise.withResolvers<void>();
  const updates=createCatalogUpdates({directory,home:directory,path:'',store,entries:()=>entries,changed:()=>{},installedChanged:()=>{},guard:()=>{}},{
    discover:async options=>({kind:'owned',target:options.catalogId==='claude'?claude.target:directory+'/'+options.catalogId,executable:options.executable,fingerprint:options.catalogId==='claude'?claude.fingerprint:'a'.repeat(64),preserve:[directory]}),
    execute:async(_target,options)=>{executions.push(options.catalogId);if(hold&&options.catalogId==='codex'){entered.resolve();await release.promise;}if(fail&&options.catalogId==='codex')throw new AppError('uncertain','update_failed');
      if(options.catalogId==='codex'&&sibling==='fingerprint')claude.fingerprint='b'.repeat(64);
      if(options.catalogId==='codex'&&sibling==='binding')claude.target=directory+'/moved';
      return '2.0.0';},
  });
  const checks:CatalogId[]=[];
  const options={store,entries:()=>entries,settled:async()=>{},updates,changed:()=>{},guard:()=>{},updated:(id:CatalogId)=>{policies.push(id);},
    check:async(id:CatalogId):Promise<CatalogCheck>=>{checks.push(id);return {status:id==='gjc'?'unsupported':'available',latestVersion:id==='gjc'?null:'2.0.0',checkedAt:1,failure:id==='gjc'?'manual_update_required':null};}};
  return {store,entries,updates,options,checks,executions,policies,entered,release,bulk:createCatalogBulk(options),hold:()=>{hold=true;},fail:()=>{fail=true;},
    siblingChange:(kind:'fingerprint'|'binding')=>{sibling=kind;},close:()=>{store.close();rmSync(directory,{recursive:true,force:true});}};
}
test('a sibling update that only rewrites a shared manifest re-plans the next item once and completes it',async()=>{
  const f=fixture();f.siblingChange('fingerprint');try{
    await f.bulk.plan(true);const batch=f.bulk.snapshot();if(!batch)throw new Error('missing batch');
    const planned=batch.items.find(item=>item.catalogId==='claude')?.jobId;
    await f.bulk.confirm(batch.id,batch.revision);
    expect(f.executions).toEqual(['codex','claude']);
    expect(f.bulk.snapshot()?.items.map(i=>[i.status,i.reason])).toEqual([['completed',null],['completed',null],['unsupported','manual_update_required']]);
    const item=f.bulk.snapshot()?.items.find(i=>i.catalogId==='claude');
    expect(item?.jobId).not.toBe(planned);
    expect(f.store.catalogUpdates().find(job=>job.id===planned)).toMatchObject({stage:'failed',failure:'update_target_changed'});
    expect(f.store.catalogUpdates().find(job=>job.id===item?.jobId)).toMatchObject({stage:'completed',installedVersion:'2.0.0',target:{fingerprint:'b'.repeat(64)}});
  }finally{await f.updates.settled();f.close();}
});
test('a sibling update that changes the next item\'s binding fails that item without re-planning',async()=>{
  const f=fixture();f.siblingChange('binding');try{
    await f.bulk.plan(true);const batch=f.bulk.snapshot();if(!batch)throw new Error('missing batch');
    await f.bulk.confirm(batch.id,batch.revision);
    expect(f.executions).toEqual(['codex']);
    expect(f.bulk.snapshot()?.items.map(i=>[i.status,i.reason])).toEqual([['completed',null],['failed','update_target_changed'],['unsupported','manual_update_required']]);
    expect(f.store.catalogUpdates().filter(job=>job.catalogId==='claude').map(job=>job.stage)).toEqual(['ready']);
  }finally{await f.updates.settled();f.close();}
});
test('whole check includes unsupported entries without preparing or executing updates',async()=>{
  const f=fixture();try{await f.bulk.plan(false);expect(f.checks).toEqual(['codex','claude','gjc']);expect(f.store.catalogUpdates()).toHaveLength(0);expect(f.executions).toHaveLength(0);expect(f.bulk.snapshot()?.items.map(i=>i.status)).toEqual(['available','available','unsupported']);}finally{f.close();}
});
test('one approval executes sequentially, keeps sessions and continues after an item fails',async()=>{
  const f=fixture();f.hold();f.fail();try{
    await f.bulk.plan(true);const batch=f.bulk.snapshot();if(!batch)throw new Error('missing batch');expect(f.executions).toHaveLength(0);
    const running=f.bulk.confirm(batch.id,batch.revision);await f.entered.promise;
    expect(f.executions).toEqual(['codex']);expect(()=>f.bulk.plan(false)).toThrow('bulk_in_progress');
    f.release.resolve();await running;
    expect(f.executions).toEqual(['codex','claude']);expect(f.bulk.snapshot()?.items.map(i=>i.status)).toEqual(['uncertain','completed','unsupported']);
    // Updates apply to open sessions by default: idle panes restart now, working ones after they finish.
    expect(f.store.catalogUpdates().every(job=>job.paneSessions==='restart-all')).toBe(true);expect(f.policies).toEqual(['claude']);
    expect(()=>f.bulk.confirm(batch.id,batch.revision)).toThrow('stale_bulk_plan');
  }finally{f.release.resolve();await f.updates.settled();f.close();}
});
test('an explicit keep choice on batch approval leaves sessions alone',async()=>{
  const f=fixture();try{
    await f.bulk.plan(true);const batch=f.bulk.snapshot();if(!batch)throw new Error('missing batch');
    await f.bulk.confirm(batch.id,batch.revision,'keep');
    expect(f.store.catalogUpdates().every(job=>job.paneSessions==='keep')).toBe(true);
  }finally{await f.updates.settled();f.close();}
});
test('a changed selection or stale approval rejects the whole batch before execution',async()=>{
  const f=fixture();try{
    await f.bulk.plan(true);const batch=f.bulk.snapshot();if(!batch)throw new Error('missing batch');
    expect(()=>f.bulk.confirm(batch.id,batch.revision+1)).toThrow('stale_bulk_plan');
    const first=f.entries[0];if(!first)throw new Error('missing entry');f.entries[0]={...first,selectedInstallationId:'replacement'};
    expect(()=>f.bulk.confirm(batch.id,batch.revision)).toThrow('stale_bulk_plan');expect(f.executions).toHaveLength(0);
  }finally{f.close();}
});
test.each(['current','ahead','unknown','missing','latest','installed'] as const)('batch rejects %s evidence on a later item before executing any installer',async(mode)=>{
  const f=fixture();let running:Promise<void>|undefined;try{
    await f.bulk.plan(true);const batch=f.bulk.snapshot(),entry=f.entries[1];if(!batch||!entry||!entry.installed)throw new Error('missing batch');
    const {lastCheck,...unchecked}=entry;
    f.entries[1]=mode==='missing'?unchecked:{...entry,...(mode==='installed'?{installed:{...entry.installed,version:null}}:
      {lastCheck:{status:mode==='latest'?'available':mode,latestVersion:mode==='latest'?'3.0.0':'2.0.0',checkedAt:2,failure:null}})};
    expect(()=>{running=f.bulk.confirm(batch.id,batch.revision);}).toThrow('stale_bulk_plan');
    expect(f.executions).toHaveLength(0);expect(f.bulk.snapshot()?.stage).toBe('ready');
  }finally{await running;await f.updates.settled();f.close();}
});
test('a plan that fails after an available check retains the attempted installation on restart',async()=>{
  const f=fixture(['codex']);
  try{
    const first=f.entries[0]!;
    f.entries[0]={...first,selectedInstallationId:'copy-a'};
    const bulk=createCatalogBulk({...f.options,updates:{...f.updates,plan:async()=>{throw new AppError('busy','target_in_use');}}});
    await bulk.plan(true);
    const saved=f.store.catalogBulk();
    expect(saved?.items[0]).toMatchObject({status:'failed',reason:'target_in_use',jobId:null,latestVersion:'2.0.0',
      planBinding:JSON.stringify(['copy-a',first.installed?.path,null,'1.0.0'])});
    expect(createCatalogBulk(f.options).snapshot()).toEqual(saved);
    if(!saved)throw new Error('Missing saved batch');
    const legacy={...saved,stage:'completed' as const,items:saved.items.map(({planBinding,...item})=>item)};
    f.store.putCatalogBulk(legacy);
    expect(createCatalogBulk(f.options).snapshot()).toEqual(legacy);
    expect(f.executions).toHaveLength(0);
  }finally{f.close();}
});

test('restart retains results but never replays interrupted batch updates',async()=>{
  const f=fixture();try{
    await f.bulk.plan(true);const batch=f.bulk.snapshot();if(!batch)throw new Error('missing batch');
    f.store.putCatalogBulk({...batch,stage:'updating',items:batch.items.map((item,i)=>i===0?{...item,status:'updating'}:item)});
    const restored=createCatalogBulk(f.options);expect(restored.snapshot()?.stage).toBe('completed');
    expect(restored.snapshot()?.items.map(i=>i.status)).toEqual(['uncertain','skipped','unsupported']);expect(f.executions).toHaveLength(0);
  }finally{f.close();}
});
test('batch approval cannot inject restart choices or paths',()=>{
  expect(parseCommand({requestId:'a',command:{kind:'catalog-update-all-confirm',batchId:'b',revision:0,paneSessions:'keep'}}).command).toMatchObject({paneSessions:'keep'});
  expect(()=>parseCommand({requestId:'a',command:{kind:'catalog-update-all-confirm',batchId:'b',revision:0,paneSessions:'everything'}})).toThrow();
  expect(()=>parseCommand({requestId:'a',command:{kind:'catalog-check-all',target:'/tmp'}})).toThrow();
});
test('a failed lookup does not prevent remaining CLI checks',async()=>{
  const f=fixture();try{
    const bulk=createCatalogBulk({...f.options,check:async id=>{
      if(id==='codex')throw new AppError('unavailable','latest_timeout');
      return f.options.check(id);
    }});
    await bulk.plan(false);
    expect(bulk.snapshot()?.items.map(i=>i.status)).toEqual(['failed','available','unsupported']);
    expect(f.executions).toHaveLength(0);
  }finally{f.close();}
});

test('read-only checks refill three slots and publish finished results immediately in their original rows',async()=>{
  const f=fixture(supportedCatalogIds);
  const gates=new Map(f.entries.map(({id})=>[id,{started:Promise.withResolvers<void>(),finish:Promise.withResolvers<void>()}]));
  const starts:CatalogId[]=[],writes:CatalogId[]=[];
  let active=0,peak=0;
  const bulk=createCatalogBulk({...f.options,changed:()=>{
    const batch=f.store.catalogBulk();
    if(batch?.stage==='checking'&&batch.revision>0){
      expect(batch.items.map(item=>item.catalogId)).toEqual([...supportedCatalogIds]);
      const updated=batch.items.find(item=>item.status!=='checking'&&!writes.includes(item.catalogId));
      if(!updated)throw new Error('expected a newly saved check');
      writes.push(updated.catalogId);
    }
  },check:async id=>{
    starts.push(id);active++;peak=Math.max(active,peak);
    const gate=gates.get(id)!;
    gate.started.resolve();
    try{
      await gate.finish.promise;
      if(id==='codex')throw new AppError('unavailable','latest_timeout');
      if(id==='omp')throw new Error('transport failed');
      if(id==='opencode')return {status:'checking',latestVersion:null,checkedAt:1,failure:null};
      return await f.options.check(id);
    }finally{active--;}
  }});
  const task=bulk.plan(false);
  try{
    await gates.get('claude')!.started.promise;
    expect(starts).toEqual(['claude','codex','gjc']);
    expect(()=>bulk.plan(false)).toThrow('bulk_in_progress');
    for(const [finished,next] of [['codex','omp'],['omp','omo'],['omo','opencode'],['opencode','pi']] as const){
      gates.get(finished)!.finish.resolve();
      await gates.get(next)!.started.promise;
    }
    expect(writes).toEqual(['codex','omp','omo','opencode']);
    expect(f.store.catalogBulk()?.items[0]?.status).toBe('checking');
    gates.get('claude')!.finish.resolve();
    gates.get('gjc')!.finish.resolve();
    await new Promise<void>(resolve=>setImmediate(resolve));
    expect(writes).toEqual(['codex','omp','omo','opencode','claude','gjc']);
    expect(bulk.busy()).toBe(true);
    gates.get('pi')!.finish.resolve();
    await task;
    expect(starts).toEqual([...supportedCatalogIds]);expect(peak).toBe(3);
    expect(writes).toHaveLength(supportedCatalogIds.length);
    const batch=f.store.catalogBulk();
    expect(batch?.items.map(i=>[i.catalogId,i.status,i.reason])).toEqual([
      ['claude','available',null],['codex','failed','latest_timeout'],['gjc','unsupported','manual_update_required'],
      ['omp','failed','bulk_check_failed'],['omo','available',null],['opencode','failed','check_in_progress'],['pi','available',null],
    ]);
    expect(batch?.stage).toBe('completed');expect(bulk.busy()).toBe(false);expect(f.store.catalogUpdates()).toEqual([]);
  }finally{for(const gate of gates.values())gate.finish.resolve();await task;f.close();}
});

for(const failure of ['sync throw','rejected promise'] as const){
  test(`non-Error ${failure} fails one item, completes the batch and permits retry`,async()=>{
    const f=fixture(supportedCatalogIds);
    const release=Promise.withResolvers<void>(),first=Promise.withResolvers<void>();
    const starts:CatalogId[]=[];
    let retry=false;
    const bulk=createCatalogBulk({...f.options,check:id=>{
      starts.push(id);
      if(retry)return Promise.resolve({status:'current',latestVersion:'3.0.0',checkedAt:2,failure:null});
      if(id==='claude'){first.resolve();return release.promise.then(()=>f.options.check(id));}
      if(id==='codex'){
        if(failure==='sync throw')throw 'lookup aborted';
        return Promise.reject('lookup aborted');
      }
      return f.options.check(id);
    }});
    const task=bulk.plan(false);
    try{
      await first.promise;
      expect(starts).toContain('codex');
      await new Promise<void>(resolve=>setImmediate(resolve));
      const firstId=bulk.snapshot()?.id;
      expect(f.store.catalogBulk()?.items.find(item=>item.catalogId==='codex')).toMatchObject({status:'failed',reason:'bulk_check_failed'});
      expect(bulk.busy()).toBe(true);expect(()=>bulk.plan(true)).toThrow('bulk_in_progress');
      release.resolve();await task;
      expect(bulk.busy()).toBe(false);
      expect(createCatalogBulk(f.options).snapshot()?.stage).toBe('completed');
      expect(f.store.catalogBulk()?.items.filter(item=>item.status==='checking')).toEqual([]);
      expect(starts).toEqual([...supportedCatalogIds]);
      retry=true;
      await bulk.plan(false);
      const fresh=f.store.catalogBulk();
      expect(fresh?.id).not.toBe(firstId);
      expect(fresh?.stage).toBe('completed');
      expect(fresh?.items.map(i=>[i.status,i.latestVersion])).toEqual(supportedCatalogIds.map(()=>['current','3.0.0']));
      await new Promise<void>(resolve=>setImmediate(resolve));
      expect(f.store.catalogBulk()).toEqual(fresh);
    }finally{release.resolve();await task;f.close();}
  });
}

test('read-only batches with zero or one installation complete',async()=>{
  for(const ids of [[],['codex']] as const){
    const f=fixture(ids);try{
      await f.bulk.plan(false);
      expect(f.checks).toEqual([...ids]);expect(f.store.catalogBulk()).toMatchObject({revision:ids.length+1,stage:'completed'});
      expect(f.bulk.busy()).toBe(false);
    }finally{f.close();}
  }
});

test('update planning waits for each job before checking the next installation',async()=>{
  const f=fixture(),entered=Promise.withResolvers<void>(),release=Promise.withResolvers<void>();
  const bulk=createCatalogBulk({...f.options,updates:{...f.updates,plan:async(id,key)=>{
    if(id==='codex'){entered.resolve();await release.promise;}
    return f.updates.plan(id,key);
  }}});
  const task=bulk.plan(true);
  try{
    await entered.promise;
    expect(f.checks).toEqual(['codex']);expect(()=>bulk.plan(false)).toThrow('bulk_in_progress');
    release.resolve();await task;
    expect(f.checks).toEqual(['codex','claude','gjc']);expect(bulk.snapshot()?.stage).toBe('ready');
  }finally{release.resolve();await task;f.close();}
});

test('repeated state notification failure drains active reads and propagates the second error',async()=>{
  const f=fixture(),entered=Promise.withResolvers<void>(),release=Promise.withResolvers<void>();
  const failure=new Error('publish failed again');
  let failedSaves=0;
  const bulk=createCatalogBulk({...f.options,check:async id=>{
    if(id==='codex'){entered.resolve();await release.promise;}
    return f.options.check(id);
  },changed:()=>{
    if((f.store.catalogBulk()?.revision??0)>=2&&failedSaves<2){
      failedSaves++;
      throw failedSaves===1?new Error('publish failed'):failure;
    }
  }});
  const task=bulk.plan(false).then(()=>null,error=>error);
  try{
    await entered.promise;
    await new Promise<void>(resolve=>setImmediate(resolve));
    expect(bulk.busy()).toBe(true);expect(()=>bulk.plan(false)).toThrow('bulk_in_progress');
    release.resolve();
    expect(await task).toBe(failure);expect(bulk.busy()).toBe(false);
    expect(failedSaves).toBe(2);
    const closed=f.store.catalogBulk();
    expect(closed).toEqual(bulk.snapshot());
    expect(closed?.stage).toBe('completed');
    expect(closed?.items.map(i=>[i.catalogId,i.status,i.reason])).toEqual([
      ['codex','failed','bulk_check_failed'],['claude','available',null],['gjc','failed','bulk_check_failed'],
    ]);
    await bulk.plan(false);
    expect(f.store.catalogBulk()?.id).not.toBe(closed?.id);
    expect(f.store.catalogBulk()?.items.map(i=>i.status)).toEqual(['available','available','unsupported']);
  }finally{release.resolve();await task;f.close();}
});

test('one transient AppError publishing a result fails that item once and continues checking',async()=>{
  const f=fixture();
  try{
    let inject=true;
    const bulk=createCatalogBulk({...f.options,changed:()=>{
      if(inject&&f.store.catalogBulk()?.revision===1){
        inject=false;throw new AppError('unavailable','notification_failed');
      }
    }});
    await bulk.plan(false);
    expect(f.store.catalogBulk()?.items.map(i=>[i.status,i.reason])).toEqual([
      ['failed','notification_failed'],['available',null],['unsupported','manual_update_required'],
    ]);
    expect(bulk.snapshot()?.stage).toBe('completed');
  }finally{f.close();}
});

test('repeated failure from the first notification closes just this batch and preserves the original exception',async()=>{
  const f=fixture();
  try{
    const first=new Error('sensitive listener error');
    let throws=0,inject=true;
    const bulk=createCatalogBulk({...f.options,changed:()=>{
      if(inject)throw ++throws===1?first:new Error('secondary notification error');
    }});
    expect(await bulk.plan(false).catch(error=>error)).toBe(first);
    const closed=bulk.snapshot();
    expect(closed?.stage).toBe('completed');expect(bulk.busy()).toBe(false);
    expect(f.store.catalogBulk()).toEqual(closed);
    expect(closed?.items.map(i=>[i.status,i.reason])).toEqual(f.entries.map(()=>['failed','bulk_check_failed']));
    expect(f.checks).toEqual([]);
    inject=false;await bulk.plan(false);
    expect(f.store.catalogBulk()?.id).not.toBe(closed?.id);
  }finally{f.close();}
});

for(const startAt of [0,2,4]){
  test(`persistent store failure at revision ${startAt} closes memory, attempts one terminal write and permits retry`,async()=>{
    const f=fixture();
    try{
      await f.bulk.plan(true);
      const previous=f.store.catalogBulk(),put=f.store.putCatalogBulk.bind(f.store);
      const attempts:string[]=[];
      const failure=new Error('sensitive storage error');
      let inject=true;
      f.store.putCatalogBulk=batch=>{
        if(inject){
          attempts.push(batch.stage);
          if(batch.revision>=startAt)throw failure;
        }
        put(batch);
      };
      const bulk=createCatalogBulk(f.options);
      expect(await bulk.plan(false).catch(error=>error)).toBe(failure);
      const memory=bulk.snapshot(),disk=f.store.catalogBulk();
      expect(attempts.filter(stage=>stage==='completed')).toHaveLength(1);
      expect(memory?.id).not.toBe(previous?.id);
      expect(memory?.stage).toBe('completed');expect(bulk.busy()).toBe(false);
      expect(memory?.items.some(i=>i.status==='checking'||i.reason?.includes('sensitive'))).toBe(false);
      expect(disk?.id).toBe(startAt===0?previous?.id:memory?.id);
      expect(disk?.stage).toBe(startAt===0?'ready':'checking');
      if(startAt>=2)expect(memory?.items[0]?.status).toBe('available');
      if(startAt===4)expect(memory?.items.map(i=>i.status)).toEqual(['available','available','unsupported']);
      inject=false;
      const reopened=createCatalogBulk(f.options);
      expect(reopened.snapshot()?.stage).toBe(startAt===0?'ready':'completed');
      await bulk.plan(false);
      const fresh=f.store.catalogBulk();
      expect(fresh?.id).not.toBe(memory?.id);expect(fresh?.stage).toBe('completed');
      expect(fresh?.items.map(i=>i.status)).toEqual(['available','available','unsupported']);
      await new Promise<void>(resolve=>setImmediate(resolve));
      expect(f.store.catalogBulk()).toEqual(fresh);
    }finally{f.close();}
  });
}

test('a failure before a new check batch is created leaves the previous ready batch intact',async()=>{
  const f=fixture();
  try{
    await f.bulk.plan(true);
    const previous=f.store.catalogBulk(),failure=new Error('settling failed');
    const bulk=createCatalogBulk({...f.options,settled:async()=>{throw failure;}});
    expect(await bulk.plan(false).catch(error=>error)).toBe(failure);
    expect(f.store.catalogBulk()).toEqual(previous);expect(bulk.snapshot()).toEqual(previous);
    expect(bulk.busy()).toBe(false);
  }finally{f.close();}
});

for(const update of [false,true]){
  test(`observer of the ${update?'ready plan':'completed check'} can immediately start another batch`,async()=>{
    const f=fixture(),observed=Promise.withResolvers<void>();
    const bulk=createCatalogBulk({...f.options,changed:()=>{
      if(f.store.catalogBulk()?.stage===(update?'ready':'completed'))observed.resolve();
    }});
    const task=bulk.plan(update);
    try{
      await observed.promise;
      expect(bulk.busy()).toBe(false);
      await bulk.plan(false);
      expect(bulk.snapshot()?.stage).toBe('completed');
    }finally{await task;f.close();}
  });
}
