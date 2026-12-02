import { expect, test } from 'bun:test';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createController } from '../../src/app/controller';
import type { CatalogEntry } from '../../src/app/catalog-types';
import type { OmoThread } from '../../src/app/omo-threads';
import type { HerdrPaneAgent } from '../../src/app/herdr-panes';
import { AppError } from '../../src/app/types';

async function fixture() {
  const directory=realpathSync(mkdtempSync(join(tmpdir(),'observation-tick-')));
  const unexpected=async():Promise<never>=>{throw new Error('unexpected operation');};
  const executable=join(directory,'omo');
  const entry:CatalogEntry={id:'omo',name:'OmO',description:{ko:'',en:''},executable:'omo',sourceUrl:'',
    method:'script',availability:'installable',reason:null,installed:{path:executable,version:'1.0.0',managed:false}};
  const pane:HerdrPaneAgent={paneId:'p',workspaceId:'w',terminalId:'t',agent:'omo',status:'idle',stateChangeSeq:1,
    foregroundPids:[1701],cwd:null,title:null};
  const state={now:1000,panes:[pane],screen:'prompt',threads:[] as OmoThread[],launch:false,failNextCensus:false,
    startedAt:'2026-01-01T00:00:00.000Z',screenGate:null as Promise<void>|null,
    agentGate:null as Promise<void>|null,threadGate:null as Promise<void>|null,failAgents:false,failScreen:false,selected:executable};
  const count={census:0,agents:0,screens:0,cpu:0};
  const timers=new Map<number,()=>void>();
  const native={selections:[],jobs:[],failure:null};
  const controller=await createController({directory,home:directory,path:'',prefixes:[],
    clock:{now:()=>state.now,schedule:(at,cb)=>{timers.set(at,cb);return ()=>{timers.delete(at);};}}},
    {engine:()=>({directory,connect:async()=>{},close:async()=>{},installations:async()=>[],jobs:async()=>[],
      targets:unexpected,check:unexpected,prepare:unexpected,activate:unexpected,update:unexpected}),
    native:()=>({snapshot:()=>native,refresh:async()=>native,restart:unexpected}),
    catalog:()=>({entries:()=>[{...entry,inventoryStatus:'ready',selectedInstallationId:state.selected,
      installed:{path:state.selected,version:'1.0.0',managed:false},
      installations:[executable,executable+'-alt'].map(path=>({id:path,catalogId:'omo',manager:'npm',root:directory,packageName:'omo',
        isDefault:path===executable,path,identityPath:path,receiptId:null,version:'1.0.0'}))}],refresh:()=>{},busy:()=>false,settled:async()=>{},
      recover:unexpected,select:unexpected,plan:unexpected,confirm:unexpected}),
    herdr:{socketPath:'/unused',agents:async()=>{
      count.agents++;const agents=structuredClone(state.panes);await state.agentGate;
      if(state.failAgents)throw new AppError('unavailable');
      return agents;
    },
      executable:async()=>state.launch?state.selected:null,
      selectExecutable:async(_id,value)=>{state.launch=value!==null;if(value)state.selected=value;},agent:unexpected,foregroundPids:unexpected,sendLine:unexpected,wait:unexpected,
      read:async()=>{count.screens++;const screen=state.screen;await state.screenGate;
        if(state.failScreen)throw new AppError('unavailable');return screen;}},
    omoThreads:async()=>{await state.threadGate;return structuredClone(state.threads);},cpuTimes:()=>{count.cpu++;return '1701 0:00.00';},
    observe:(_installations,_managed,_rows,_catalog,context)=>{
      count.census++;
      if(state.failNextCensus){state.failNextCensus=false;throw new AppError('unavailable');}
      const agent=context?.herdrAgents?.[0];
      return [{id:'p-'+state.startedAt,pid:1701,startedAt:state.startedAt,installationId:null,executable,cwd:null,runningVersion:null,
        control:agent?'herdr-pane':'observation-only',runningEngineVersion:context?.omoThreads?.[0]?.registration?.engineVersion??null,
        ...(agent?{herdrPane:{paneId:agent.paneId,status:agent.status,stateChangeSeq:agent.stateChangeSeq,
          screenIdle:context?.paneScreens?.has(agent.paneId)?context.paneScreens.get(agent.paneId)==='prompt':null,cpuQuiet:context?.cpuQuiet?.get(1701)??null}}:{})}];
    }});
  const tick=()=>{state.now+=15000;const cb=timers.get(state.now);if(!cb)throw new Error('periodic timer missing');cb();};
  return {controller,state,count,pane,tick,timers,dispose:()=>rmSync(directory,{recursive:true,force:true})};
}

test('a stable pane still gets fresh process, screen, CPU and launch observations once per tick',async()=>{
  const f=await fixture();
  try{
    expect(f.count.census).toBe(1);
    let launchSeen=false,events=0;
    const off=f.controller.subscribe(()=>{events++;if(f.controller.snapshot().catalog?.[0]?.herdrLaunch?.status==='applied')launchSeen=true;});
    f.state.launch=true;
    for(let tick=1;tick<=3;tick++){
      const before=events;f.tick();await f.controller.settled();
      expect(f.count).toEqual({census:1+tick,agents:1+tick,screens:1+tick,cpu:tick});
      expect(events-before).toBe(tick===1?2:1);
    }
    expect(launchSeen).toBe(true);off();
    expect(f.controller.snapshot().external[0]?.herdrPane?.cpuQuiet).toBe(true);
    f.state.startedAt='2026-02-01T00:00:00.000Z';
    f.tick();
    expect(f.controller.snapshot().external.map(row=>[row.startedAt,row.processState])).toEqual([
      ['2026-02-01T00:00:00.000Z','observed'],['2026-01-01T00:00:00.000Z','exited']]);
    await f.controller.settled();
  }finally{await f.controller.close();f.dispose();}
});

test('pane removal, discovery, changed screens and registration, and a failed census refresh in the same tick',async()=>{
  const f=await fixture(),snapshot=()=>f.controller.snapshot();
  try{
    f.state.panes=[];
    f.tick();await f.controller.settled();
    expect(snapshot().external[0]?.control).toBe('observation-only');
    const empty=f.count.census;
    f.tick();await f.controller.settled();expect(f.count.census-empty).toBe(1);
    f.state.panes=[{...f.pane,stateChangeSeq:2,status:'working'}];
    f.state.screen='working';
    f.tick();await f.controller.settled();
    expect(snapshot().external[0]?.herdrPane).toMatchObject({status:'working',stateChangeSeq:2,screenIdle:false});
    f.state.screen='prompt';f.tick();await f.controller.settled();
    expect(snapshot().external[0]?.herdrPane?.screenIdle).toBe(true);
    f.state.threads=[{sessionId:'test',sessionPath:'/tmp/session.jsonl',socket:'/socket',alive:true,endpoint_kind:'tui',
      registration:{pid:1701,processStartTime:f.state.startedAt,instance_id:'test',socket:'/socket',engineVersion:'2.0.0'}}];
    f.tick();await f.controller.settled();
    expect(snapshot().external[0]?.runningEngineVersion).toBe('2.0.0');
    const before=f.count.census;f.state.failNextCensus=true;
    f.tick();expect(snapshot().observationFailure).toBe('process_observation_unavailable');
    await f.controller.settled();
    expect(snapshot().observationFailure).toBeNull();expect(f.count.census-before).toBe(2);
  }finally{await f.controller.close();f.dispose();}
});

test('an older screen read cannot overwrite a later observation or publish after closing',async()=>{
  const f=await fixture(),release=Promise.withResolvers<void>();
  let closed=false;
  try{
    f.state.screenGate=release.promise;f.state.screen='prompt';f.tick();
    await new Promise<void>(resolve=>setImmediate(resolve));
    f.state.screenGate=null;f.state.screen='working';f.tick();
    await new Promise<void>(resolve=>setImmediate(resolve));
    expect(f.controller.snapshot().external[0]?.herdrPane?.screenIdle).toBe(false);
    release.resolve();await f.controller.settled();
    expect(f.controller.snapshot().external[0]?.herdrPane?.screenIdle).toBe(false);
    const stopRead=Promise.withResolvers<void>();f.state.screenGate=stopRead.promise;f.tick();
    await new Promise<void>(resolve=>setImmediate(resolve));
    const before=f.count.census;
    const close=f.controller.close();stopRead.resolve();await close;closed=true;
    expect(f.count.census).toBe(before);expect(f.timers.size).toBe(0);
  }finally{release.resolve();if(!closed)await f.controller.close();f.dispose();}
});

test('failed screen and agent reads clear their hints, and the next tick recovers them',async()=>{
  const f=await fixture();
  try{
    f.state.failScreen=true;f.tick();await f.controller.settled();
    expect(f.controller.snapshot().external[0]?.herdrPane?.screenIdle).toBeNull();
    f.state.failScreen=false;f.tick();await f.controller.settled();
    expect(f.controller.snapshot().external[0]?.herdrPane?.screenIdle).toBe(true);
    f.state.failAgents=true;f.tick();await f.controller.settled();
    expect(f.controller.snapshot().external[0]?.control).toBe('observation-only');
    f.state.failAgents=false;f.tick();await f.controller.settled();
    expect(f.controller.snapshot().external[0]?.control).toBe('herdr-pane');
  }finally{await f.controller.close();f.dispose();}
});

test('newer pane discovery wins when an earlier request replies later',async()=>{
  const f=await fixture(),release=Promise.withResolvers<void>();
  try{
    f.state.agentGate=release.promise;f.tick();
    f.state.agentGate=null;f.state.panes=[{...f.pane,paneId:'new',status:'working'}];f.tick();
    await new Promise<void>(resolve=>setImmediate(resolve));
    const afterNew=f.count.census;
    expect(f.controller.snapshot().external[0]?.herdrPane?.paneId).toBe('new');
    release.resolve();await f.controller.settled();
    expect(f.count.census).toBe(afterNew);
    expect(f.controller.snapshot().external[0]?.herdrPane?.paneId).toBe('new');
  }finally{release.resolve();await f.controller.close();f.dispose();}
});

test('a slow stable screen read still gets a fresh census and eligible CPU sample',async()=>{
  const f=await fixture(),release=Promise.withResolvers<void>();
  try{
    f.state.screenGate=release.promise;f.tick();
    await new Promise<void>(resolve=>setImmediate(resolve));
    const before={...f.count};
    f.state.now+=1000;release.resolve();await f.controller.settled();
    expect(f.count.census-before.census).toBe(1);
    expect(f.count.cpu-before.cpu).toBe(1);
    expect(f.controller.snapshot().observedAt).toBe(f.state.now);
  }finally{release.resolve();await f.controller.close();f.dispose();}
});

test('periodic and explicit reads sharing the same pane discovery publish only the newest screen',async()=>{
  const f=await fixture(),agents=Promise.withResolvers<void>(),screen=Promise.withResolvers<void>();
  try{
    f.state.agentGate=agents.promise;
    const refresh=f.controller.command({requestId:'refresh-race',command:{kind:'refresh'}});
    await new Promise<void>(resolve=>setImmediate(resolve));expect(f.count.agents).toBe(2);
    f.state.agentGate=null;f.state.screen='working';f.state.screenGate=screen.promise;
    f.tick();await new Promise<void>(resolve=>setImmediate(resolve));expect(f.count.screens).toBe(2);
    f.state.screen='prompt';f.state.screenGate=null;agents.resolve();await refresh;
    expect(f.controller.snapshot().external[0]?.herdrPane?.screenIdle).toBe(true);
    screen.resolve();await f.controller.settled();
    expect(f.controller.snapshot().external[0]?.herdrPane?.screenIdle).toBe(true);
  }finally{agents.resolve();screen.resolve();await f.controller.close();f.dispose();}
});

test('a delayed periodic thread read cannot overwrite a successful catalog selection',async()=>{
  const f=await fixture(),threads=Promise.withResolvers<void>();
  try{
    const next=f.state.selected+'-alt';
    f.state.launch=true;f.state.threadGate=threads.promise;f.tick();
    await new Promise<void>(resolve=>setImmediate(resolve));
    const selected=await f.controller.command({requestId:'concurrent-select',command:{kind:'catalog-select',catalogId:'omo',installationId:next}});
    expect(selected.catalog?.[0]?.herdrLaunch?.executable).toBe(next);
    threads.resolve();await f.controller.settled();
    expect(f.controller.snapshot().catalog?.[0]?.herdrLaunch?.executable).toBe(next);
  }finally{threads.resolve();await f.controller.close();f.dispose();}
});
