import { expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { AppStore } from '../../src/app/store';
import { createCatalogUpdates, updateBinding } from '../../src/app/catalog-updates';
import { AppError } from '../../src/app/types';
import type { RemovalTarget } from '../../src/app/catalog-removal-target';
import { parseCommand } from '../../src/app/validation';
import type { CatalogEntry } from '../../src/app/catalog-types';
import { UpdateExecutionError } from '../../src/app/catalog-update-target';
import type { executeUpdate } from '../../src/app/catalog-update-target';

type EntryChange=Omit<Partial<CatalogEntry>,'lastCheck'>&{readonly lastCheck?:CatalogEntry['lastCheck']};
test('unsupported persisted ready updates remain stored but cannot resolve or execute',async()=>{
  const f=fixture();try{
    const ready=await f.updates.plan('codex','old');const legacy={...ready,catalogId:'maki' as const};f.store.putCatalogUpdate(legacy);
    await expect(f.updates.targetFor('maki')).rejects.toThrow('cli_not_supported');
    await expect(f.updates.plan('maki','new')).rejects.toThrow('cli_not_supported');
    await expect(f.updates.confirm(legacy.id,legacy.revision)).rejects.toThrow('cli_not_supported');
    expect(f.store.catalogUpdates()[0]?.catalogId).toBe('maki');expect(f.executions()).toBe(0);
  }finally{f.close();}
});

function fixture() {
  const directory=realpathSync(mkdtempSync('/tmp/catalog-update-'));
  mkdirSync(directory+'/cli/bin',{recursive:true});writeFileSync(directory+'/cli/bin/codex','#!/bin/sh\necho 1.0.0\n',{mode:0o755});
  const store=new AppStore(directory);
  let executions=0,blocked=false,fingerprint='a'.repeat(64);
  const entered=Promise.withResolvers<void>(),release=Promise.withResolvers<void>();
  const target=():RemovalTarget=>({kind:'owned',target:directory+'/cli',executable:directory+'/cli/bin/codex',preserve:[directory],fingerprint});
  let entry:CatalogEntry={id:'codex',name:'Codex',description:{ko:'',en:''},executable:'codex',sourceUrl:'https://codex.sh',method:'script',availability:'installable',reason:null,
    lastCheck:{status:'available',latestVersion:'2.0.0',checkedAt:1,failure:null},installed:{path:target().executable,version:'1.0.0',managed:true}};
  let boundary:'discover'|'guard'|'mutation'|null=null;
  const paused=Promise.withResolvers<void>(),resume=Promise.withResolvers<void>();
  const pause=async(point:typeof boundary)=>{if(boundary===point){paused.resolve();await resume.promise;}};
  const options={directory,home:directory,path:'',store,changed:()=>{},installedChanged:()=>{},
    entries:()=>[entry],
    guard:async()=>{if(blocked)throw new AppError('busy','running_sessions');await pause('guard');}};
  const dependencies={discover:async()=>{await pause('discover');return target();},
    execute:async(_target:Parameters<typeof executeUpdate>[0],execution:Parameters<typeof executeUpdate>[1])=>{
      await pause('mutation');
      try{execution.beforeMutation?.();}catch(error){if(!(error instanceof Error))throw error;throw new UpdateExecutionError(false,error);}
      executions++;entered.resolve();await release.promise;return '2.0.0';
    }};
  const updates=createCatalogUpdates(options,dependencies);
  return {store,updates,options,dependencies,entered,release,target,executions:()=>executions,
    block:()=>{blocked=true;},replace:()=>{fingerprint='b'.repeat(64);},
    entry:()=>entry,change:(fields:EntryChange)=>{
      const {lastCheck,...rest}={...entry,...fields};entry=lastCheck?{...rest,lastCheck}:rest;
    },
    pause:(point:NonNullable<typeof boundary>)=>{boundary=point;return {entered:paused.promise,release:resume.resolve};},
    close:()=>{store.close();rmSync(directory,{recursive:true,force:true});}};
}
const invalidEvidence:readonly {readonly name:string;readonly fields:EntryChange}[]=[
  {name:'missing latest check',fields:{lastCheck:undefined}},
  ...(['current','ahead','unknown','checking','failed','unsupported'] as const).map(status=>({name:status,fields:{lastCheck:{status,latestVersion:'2.0.0',checkedAt:2,failure:null}}})),
  ...(['1.0.0','0.9.0','1.0.0+build','1.0.0-rc.1','v2.0.0','2.0','01.0.0','not-a-version',null] as const).map(latestVersion=>({name:`latest ${latestVersion}`,fields:{lastCheck:{status:'available' as const,latestVersion,checkedAt:2,failure:null}}})),
  ...([null,'not-a-version'] as const).map(version=>({name:`installed ${version}`,fields:{installed:{path:'unused',version,managed:true}}})),
];
test('canonical and launcher paths for the same selected payload remain updateable',async()=>{
  const f=fixture();try{
    const alias=f.options.directory+'/codex-alias';
    symlinkSync(f.target().executable,alias);
    f.change({installed:{path:alias,version:'1.0.0',managed:true}});
    const job=await f.updates.plan('codex','alias');
    f.release.resolve();await f.updates.confirm(job.id,job.revision);await f.updates.settled();
    expect(f.executions()).toBe(1);
    expect(f.store.catalogUpdates()[0]?.stage).toBe('completed');
  }finally{f.release.resolve();await f.updates.settled();f.close();}
});
test('repeated pre-mutation checks preserve the execution revision they own',async()=>{
  const f=fixture();try{
    const updates=createCatalogUpdates(f.options,{...f.dependencies,execute:async(_target,options)=>{
      options.beforeMutation?.();options.beforeMutation?.();return '2.0.0';
    }});
    const job=await updates.plan('codex','multiple-boundaries');
    await updates.confirm(job.id,job.revision);await updates.settled();
    expect(f.store.catalogUpdates()[0]).toMatchObject({stage:'completed',execution:'verified'});
  }finally{f.close();}
});
for(const {name,fields} of invalidEvidence)test(`planning rejects ${name} without creating or executing an update`,async()=>{
  const f=fixture();try{
    f.change(fields.installed?{...fields,installed:{...fields.installed,path:f.target().executable}}:fields);
    await expect(f.updates.plan('codex','rejected')).rejects.toMatchObject({code:'conflict',detail:'stale_update_plan'});
    expect(f.store.catalogUpdates()).toHaveLength(0);expect(f.executions()).toBe(0);
  }finally{f.close();}
});
for(const {name,fields} of invalidEvidence)test(`confirmation rejects ${name} before invoking the installer`,async()=>{
  const f=fixture();try{
    const job=await f.updates.plan('codex','request');
    f.change(fields.installed?{...fields,installed:{...fields.installed,path:f.target().executable}}:fields);
    await expect(f.updates.confirm(job.id,job.revision)).rejects.toMatchObject({code:'conflict',detail:'stale_update_plan'});
    expect(f.executions()).toBe(0);expect(f.store.catalogUpdates()[0]?.stage).toBe('ready');
  }finally{f.release.resolve();await f.updates.settled();f.close();}
});
test.each([['1.9.0','1.10.0'],['2.0.0-rc.1','2.0.0']] as const)('valid newer %s to %s updates still execute',async(beforeVersion,latestVersion)=>{
  const f=fixture();try{
    f.change({installed:{path:f.target().executable,version:beforeVersion,managed:true},lastCheck:{status:'available',latestVersion,checkedAt:2,failure:null}});
    const job=await f.updates.plan('codex','request');
    f.release.resolve();await f.updates.confirm(job.id,job.revision);await f.updates.settled();
    expect(f.executions()).toBe(1);expect(f.store.catalogUpdates()[0]?.stage).toBe('completed');
  }finally{f.release.resolve();await f.updates.settled();f.close();}
});
test.each(['installed','latest','selection','path','legacy'] as const)('confirmation rejects changed %s evidence',async(mode)=>{
  const f=fixture();try{
    const job=await f.updates.plan('codex','request'),entry=f.entry();
    if(mode==='legacy')f.store.putCatalogUpdate({...job,checkedVersion:null});
    else if(mode==='latest')f.change({lastCheck:{status:'available',latestVersion:'3.0.0',checkedAt:2,failure:null}});
    else if(mode==='selection')f.change({selectedInstallationId:'other'});
    else if(entry.installed)f.change({installed:{...entry.installed,...(mode==='installed'?{version:'1.1.0'}:{path:'/other/codex'})}});
    await expect(f.updates.confirm(job.id,job.revision)).rejects.toMatchObject({detail:'stale_update_plan'});
    expect(f.executions()).toBe(0);
  }finally{f.release.resolve();await f.updates.settled();f.close();}
});
test.each(['current','unknown'] as const)('a legacy ready plan cannot replace %s installed evidence with history',async(status)=>{
  const f=fixture();try{
    const job=await f.updates.plan('codex','old');
    f.store.putCatalogUpdate({...job,checkedVersion:null});
    f.change({installed:{path:f.target().executable,version:status==='current'?'1.0.0':null,managed:true,lastVerifiedVersion:'1.0.0'},
      lastCheck:{status,latestVersion:status==='current'?'1.0.0':'2.0.0',checkedAt:2,failure:null}});
    await expect(f.updates.confirm(job.id,job.revision)).rejects.toMatchObject({code:'conflict',detail:'stale_update_plan'});
    expect(f.executions()).toBe(0);expect(f.store.catalogUpdates()[0]?.stage).toBe('ready');
  }finally{f.release.resolve();await f.updates.settled();f.close();}
});
for(const action of ['plan','confirm'] as const)for(const point of ['discover','guard'] as const)
test(`${action} rejects evidence changed while awaiting ${point}`,async()=>{
  const f=fixture();try{
    const job=action==='confirm'?await f.updates.plan('codex','request'):null;
    const gate=f.pause(point);
    const result=job?f.updates.confirm(job.id,job.revision):f.updates.plan('codex','request');
    const rejected=result.then(()=>null,error=>error);
    await gate.entered;
    f.change({lastCheck:{status:'available',latestVersion:'3.0.0',checkedAt:2,failure:null}});gate.release();
    expect(await rejected).toMatchObject({detail:'stale_update_plan'});expect(f.executions()).toBe(0);
    expect(f.store.catalogUpdates()).toHaveLength(job?1:0);
  }finally{f.release.resolve();await f.updates.settled();f.close();}
});
test.each(['latest','installed','consent','revision','identity'] as const)('%s changed during executor preflight prevents the actual mutation',async(mode)=>{
  const f=fixture();let permitted=true;try{
    const job=await f.updates.plan('codex','request'),gate=f.pause('mutation');
    await f.updates.confirm(job.id,job.revision,()=>permitted);await gate.entered;
    if(mode==='latest')f.change({lastCheck:{status:'current',latestVersion:'1.0.0',checkedAt:2,failure:null}});
    else if(mode==='installed')f.change({installed:{path:f.target().executable,version:null,managed:true}});
    else if(mode==='consent')permitted=false;
    else if(mode==='identity')writeFileSync(f.target().executable,'changed payload');
    else {const current=f.store.catalogUpdates()[0];if(!current)throw new Error('missing job');f.store.putCatalogUpdate({...current,revision:current.revision+1});}
    gate.release();
    f.release.resolve();await f.updates.settled();
    expect(f.executions()).toBe(0);
    expect(f.store.catalogUpdates()[0]).toMatchObject({stage:'failed',execution:'not-started',
      failure:mode==='consent'?'policy_changed':mode==='identity'?'update_target_changed':'stale_update_plan'});
  }finally{f.release.resolve();await f.updates.settled();f.close();}
});
test('catalog update requires confirmation and records the verified version',async()=>{
  const f=fixture();
  try {
    const job=await f.updates.plan('codex','request');
    expect(f.executions()).toBe(0);
    await expect(f.updates.confirm(job.id,1)).rejects.toThrow('stale_update_plan');
    await f.updates.confirm(job.id,0);await f.entered.promise;
    await expect(f.updates.confirm(job.id,0)).rejects.toThrow('update_in_progress');
    f.release.resolve();await f.updates.settled();
    expect(f.store.catalogUpdates()[0]).toMatchObject({stage:'completed',beforeVersion:'1.0.0',installedVersion:'2.0.0'});
    expect(f.executions()).toBe(1);
  } finally {f.release.resolve();await f.updates.settled();f.close();}
});
test('changed ownership or a newly running session blocks an approved update',async()=>{
  const f=fixture();
  try {
    const job=await f.updates.plan('codex','request');f.replace();
    await expect(f.updates.confirm(job.id,0)).rejects.toThrow('update_target_changed');
    const fresh=await f.updates.plan('codex','fresh');f.block();
    await expect(f.updates.confirm(fresh.id,0)).rejects.toThrow('running_sessions');
    expect(f.executions()).toBe(0);
  } finally {f.close();}
});
test('restart marks an interrupted update uncertain and refuses automatic retry',async()=>{
  const f=fixture();
  try {
    const job=await f.updates.plan('codex','request');
    f.store.putCatalogUpdate({...job,stage:'updating'});
    const resumed=createCatalogUpdates(f.options,f.dependencies);
    await expect(resumed.plan('codex','next')).rejects.toThrow('inspect_interrupted_update');
    expect(f.store.catalogUpdates()[0]?.stage).toBe('uncertain');
    expect(f.executions()).toBe(0);
  } finally {f.close();}
});
test('withdrawing automatic consent during target discovery prevents execution',async()=>{
  const f=fixture();
  try {
    const job=await f.updates.plan('codex','request');
    await expect(f.updates.confirm(job.id,0,()=>false)).rejects.toThrow('policy_changed');
    expect(f.executions()).toBe(0);
  } finally {f.close();}
});
test('policy binding follows the installation source rather than mutable version fingerprints',()=>{
  const f=fixture();
  try {
    const original=updateBinding(f.target());f.replace();
    expect(updateBinding(f.target())).toBe(original);
    expect(updateBinding({...f.target(),executable:'/elsewhere/codex'})).not.toBe(original);
  } finally {f.close();}
});
test('catalog update commands reject injected paths and invalid revisions',()=>{
  for(const kind of ['catalog-update','catalog-update-all'] as const){
    const command=kind==='catalog-update'?{kind,catalogId:'codex' as const}:{kind};
    expect(parseCommand({requestId:'x',command}).command).toEqual(command);
    for(const paneSessions of ['keep','restart-idle','restart-all'] as const)
      expect(parseCommand({requestId:'x',command:{...command,paneSessions}}).command).toEqual({...command,paneSessions});
    expect(()=>parseCommand({requestId:'x',command:{...command,paneSessions:'unsafe'}})).toThrow();
    expect(()=>parseCommand({requestId:'x',command:{...command,target:'/etc'}})).toThrow();
    expect(()=>parseCommand({requestId:'x',command:{...command,revision:0}})).toThrow();
  }
  expect(()=>parseCommand({requestId:'x',command:{kind:'catalog-update',catalogId:'not-a-cli'}})).toThrow();
  expect(()=>parseCommand({requestId:'x',command:{kind:'catalog-update-plan',catalogId:'codex',target:'/etc'}})).toThrow();
  expect(()=>parseCommand({requestId:'x',command:{kind:'catalog-update-confirm',jobId:'x',revision:-1}})).toThrow();
});
