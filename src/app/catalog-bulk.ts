import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { catalogCheckBinding, catalogIds, isSupportedCli } from './catalog-types';
import type { CatalogCheck, CatalogEntry, CatalogId } from './catalog-types';
import { catalogUpdateEvidence, updateBinding } from './catalog-updates';
import type { createCatalogUpdates } from './catalog-updates';
import type { AppStore } from './store';
import { AppError } from './types';

export const catalogBulkSchema=z.object({
  id:z.string().uuid(),revision:z.number().int().nonnegative(),
  stage:z.enum(['checking','planning','ready','updating','completed']),
  items:z.array(z.object({catalogId:z.enum(catalogIds),name:z.string(),beforeVersion:z.string().nullable(),latestVersion:z.string().nullable(),
    status:z.enum(['checking','available','current','ahead','unknown','unsupported','failed','ready','updating','completed','skipped','uncertain']),
    reason:z.string().nullable(),jobId:z.string().nullable(),jobRevision:z.number().int().nonnegative().nullable(),
    planBinding:z.string().optional(),
  }).strict()).max(catalogIds.length),
}).strict();
export type CatalogBulk=z.infer<typeof catalogBulkSchema>;
type Options={readonly store:AppStore;readonly entries:()=>readonly CatalogEntry[];readonly settled:()=>Promise<void>;
  readonly check:(id:CatalogId)=>Promise<CatalogCheck>;readonly updates:ReturnType<typeof createCatalogUpdates>;
  readonly changed:()=>void;readonly guard:()=>void;readonly updated:(catalogId:CatalogId,version:string)=>void;};

/** One durable, revision-bound batch; service restart never resumes a mutation. */
export function createCatalogBulk(options:Options){
  let current=options.store.catalogBulk();
  let running=false;
  if(current&&['checking','planning','updating'].includes(current.stage)){
    current={...current,revision:current.revision+1,stage:'completed',items:current.items.map(item=>{
      if(!['checking','ready','updating'].includes(item.status))return item;
      const job=options.store.catalogUpdates().find(job=>job.id===item.jobId);
      return {...item,status:job?.stage==='completed'?'completed':item.status==='updating'?'uncertain':'skipped',reason:'service_restarted'};
    })};
    options.store.putCatalogBulk(current);
  }
  function save(next:CatalogBulk):void{current=next;options.store.putCatalogBulk(next);options.changed();}
  function changeItem(id:CatalogId,fields:Partial<CatalogBulk['items'][number]>):void{
    if(!current)throw new AppError('not_found','bulk_missing');
    save({...current,revision:current.revision+1,items:current.items.map(item=>item.catalogId===id?{...item,...fields}:item)});
  }
  function stage(value:CatalogBulk['stage']):void{
    if(!current)throw new AppError('not_found','bulk_missing');
    save({...current,revision:current.revision+1,stage:value});
  }
  async function lookup(id:CatalogId){
    const check=await options.check(id);
    if(check.status==='checking')throw new AppError('busy','check_in_progress');
    return {status:check.status,latestVersion:check.latestVersion,reason:check.failure};
  }
  function failItem(id:CatalogId,error:unknown,planBinding?:string){
    const reason=error instanceof AppError?error.detail:planBinding?'bulk_plan_failed':'bulk_check_failed';
    changeItem(id,{status:'failed',reason,...(planBinding?{planBinding}:{})});
  }
  async function checkAll(entries:readonly CatalogEntry[]):Promise<void>{
    const pending=entries.values();
    let stopped=false;
    async function worker(){
      try{
        while(!stopped){
          const next=pending.next();
          if(next.done)return;
          const id=next.value.id;
          let result;
          try{result=await lookup(id);}
          catch(error){
            if(!stopped)failItem(id,error);
            continue;
          }
          if(stopped)return;
          try{changeItem(id,result);}
          catch(error){
            if(!(error instanceof Error))throw error;
            failItem(id,error);
          }
        }
      }catch(error){stopped=true;throw error;}
    }
    // Even a failed store write must drain started lookups before another batch can acquire the lock.
    const workers=Array.from({length:Math.min(3,entries.length)},worker);
    const outcomes=await Promise.allSettled(workers);
    for(const outcome of outcomes)if(outcome.status==='rejected')throw outcome.reason;
  }
  function closeInterruptedCheck(id:string|undefined):void{
    if(!id||current?.id!==id||current.stage!=='checking')return;
    current={...current,revision:current.revision+1,stage:'completed',items:current.items.map(item=>
      item.status==='checking'?{...item,status:'failed',reason:'bulk_check_failed'}:item)};
    // Keep the live snapshot retryable even if storage is unavailable. Restart recovers the durable row.
    try{options.store.putCatalogBulk(current);}catch{/* Preserve the original operation error. */}
  }
  function plan(update:boolean):Promise<void>{
    if(running)throw new AppError('busy','bulk_in_progress');
    options.guard();running=true;
    return (async()=>{
    let checkId:string|undefined,checkFailed=false;
    try{
      await options.settled();
      const entries=options.entries().filter(entry=>isSupportedCli(entry.id)&&entry.installed);
      const id=randomUUID();
      if(!update)checkId=id;
      save({id,revision:0,stage:update?'planning':'checking',items:entries.map(entry=>({
        catalogId:entry.id,name:entry.name,beforeVersion:entry.installed?.version??null,latestVersion:null,
        status:'checking',reason:null,jobId:null,jobRevision:null,
      }))});
      if(!update){
        await checkAll(entries);
        stage('completed');
        return;
      }
      for(const entry of entries){
        let planBinding:string|undefined;
        try{
          const check=await lookup(entry.id);
          changeItem(entry.id,check);
          if(check.status==='available'){
            planBinding=catalogCheckBinding(entry);
            const job=await options.updates.plan(entry.id,`bulk:${current?.id}`);
            const selected=options.entries().find(row=>row.id===entry.id);
            if(!selected||job.beforeVersion!==entry.installed?.version||selected.selectedInstallationId!==entry.selectedInstallationId
              ||selected.installed?.path!==entry.installed?.path)throw new AppError('source_changed','installation_selection_changed');
            changeItem(entry.id,{status:'ready',beforeVersion:job.beforeVersion,jobId:job.id,jobRevision:job.revision});
          }
        }catch(error){
          if(!(error instanceof Error))throw error;
          failItem(entry.id,error,planBinding);
        }
      }
      stage('ready');
    }catch(error){
      if(!update){checkFailed=true;closeInterruptedCheck(checkId);}
      throw error;
    }finally{
      running=false;
      if(checkFailed){
        try{options.changed();}catch{/* A failing listener must not replace the operation error. */}
      }else options.changed();
    }
    })();
  }
  // Updates apply to open sessions by default: idle panes restart into the same conversation
  // right away and working panes once they finish. Restarts run in the background per item.
  function confirm(id:string,revision:number,paneSessions:'keep'|'restart-idle'|'restart-all'='restart-all'):Promise<void>{
    if(running)throw new AppError('busy','bulk_in_progress');
    if(!current||current.id!==id||current.revision!==revision||current.stage!=='ready')throw new AppError('conflict','stale_bulk_plan');
    options.guard();
    const items=current.items.filter(item=>item.status==='ready');
    if(!items.length)throw new AppError('conflict','bulk_no_updates');
    // Check every approval before the first write, including selected-installation identity.
    for(const item of items){
      if(!isSupportedCli(item.catalogId))throw new AppError('unsupported','cli_not_supported');
      const job=options.store.catalogUpdates().find(job=>job.id===item.jobId);
      const entry=options.entries().find(entry=>entry.id===item.catalogId);
      const evidence=catalogUpdateEvidence(entry);
      if(!job||job.stage!=='ready'||job.revision!==item.jobRevision||!entry
        ||!evidence||evidence.beforeVersion!==job.beforeVersion||evidence.checkedVersion!==job.checkedVersion
        ||item.latestVersion!==job.checkedVersion
        ||(entry.selectedInstallationId??null)!==(job.installationId??null)
        ||entry.installed?.version!==item.beforeVersion)
        throw new AppError('conflict','stale_bulk_plan');
    }
    running=true;stage('updating');
    return (async()=>{
    try{
      for(const item of items){
        try{
          if(item.jobId===null||item.jobRevision===null)throw new AppError('conflict','stale_bulk_plan');
          let jobId=item.jobId,jobRevision=item.jobRevision;
          const permitted=()=>{
            const selected=options.entries().find(entry=>entry.id===item.catalogId);
            const planned=options.store.catalogUpdates().find(job=>job.id===jobId);
            return !!planned&&!!selected&&(selected.selectedInstallationId??null)===(planned.installationId??null)
              &&selected.installed?.version===item.beforeVersion;
          };
          if(!permitted())throw new AppError('source_changed','installation_selection_changed');
          changeItem(item.catalogId,{status:'updating'});
          try{await options.updates.confirm(jobId,jobRevision,permitted,paneSessions);}
          catch(error){
            // An earlier item can rewrite a manifest shared by the whole prefix (bun's global
            // package.json and bun.lock), which changes this item's reviewed fingerprint while
            // the approved binding and installed version are untouched. Re-plan once; any other
            // drift still fails the item.
            if(!(error instanceof AppError)||error.detail!=='update_target_changed')throw error;
            const stale=options.store.catalogUpdates().find(job=>job.id===jobId);
            const fresh=await options.updates.targetFor(item.catalogId);
            if(!stale||updateBinding(fresh)!==updateBinding(stale.target)||!permitted())throw error;
            const replanned=await options.updates.plan(item.catalogId,`${current?.id}:replan:${item.catalogId}`);
            options.store.putCatalogUpdate({...stale,stage:'failed',revision:stale.revision+1,failure:'update_target_changed',updatedAt:Date.now()});
            jobId=replanned.id;jobRevision=replanned.revision;changeItem(item.catalogId,{jobId,jobRevision});
            await options.updates.confirm(jobId,jobRevision,permitted,paneSessions);
          }
          await options.updates.settled();
          const job=options.store.catalogUpdates().find(job=>job.id===jobId);
          if(!job||!['completed','failed','uncertain'].includes(job.stage))throw new AppError('uncertain','bulk_result_missing');
          changeItem(item.catalogId,{status:job.stage==='completed'?'completed':job.stage==='uncertain'?'uncertain':'failed',reason:job.failure});
          if(job.stage==='completed'&&job.installedVersion)options.updated(item.catalogId,job.installedVersion);
        }catch(error){
          if(!(error instanceof Error))throw error;
          changeItem(item.catalogId,{status:'failed',reason:error instanceof AppError?error.detail:'bulk_update_failed'});
        }
        await options.settled();
      }
      stage('completed');
    }finally{running=false;options.changed();}
    })();
  }
  return {plan,confirm,busy:()=>running,snapshot:()=>current};
}
