import { useEffect, useRef, useState } from 'react';
import type { AppCommand, AppSnapshot } from '../src/app/types';
import { Button } from './primitives';
import { useLanguage } from './i18n';
import { workspaceBusy } from './automation-settings';

type Props={readonly snapshot:AppSnapshot;readonly guardSnapshot?:AppSnapshot;readonly act:(command:AppCommand)=>Promise<boolean>;readonly disabled:boolean};

export function CatalogBulkActions({snapshot,guardSnapshot=snapshot,act,disabled}:Props) {
  const {t}=useLanguage();
  const batch=snapshot.catalogBulk;
  const [pending,setPending]=useState(false);
  // Both commands run in the background; until the batch or the inventory visibly moves, the request already sent stands.
  const [requested,setRequested]=useState<{readonly server:string|undefined;readonly state:string}|null>(null);
  const busy=useRef(false);
  const active=!!batch&&['checking','planning','updating'].includes(batch.stage);
  const state=JSON.stringify([batch?.id,batch?.revision,batch?.stage,(snapshot.catalog??[]).map(entry=>[entry.id,entry.inventoryStatus??null,entry.lastCheck?.status??null,entry.lastCheck?.checkedAt??null])]);
  const blocked=disabled||pending||!!requested||active||workspaceBusy(guardSnapshot)||snapshot.service!=='ready';
  const installed=(snapshot.catalog??[]).some(entry=>entry.installed);
  const available=(snapshot.catalog??[]).filter(entry=>entry.installed&&entry.lastCheck?.status==='available'&&entry.updateSupport?.kind!=='unsupported'
    &&entry.inventoryStatus!=='checking'&&entry.inventoryStatus!=='failed'&&!snapshot.catalogUpdates?.some(job=>job.catalogId===entry.id&&['updating','uncertain'].includes(job.stage))).length;
  useEffect(()=>{if(requested&&(requested.server!==snapshot.serverInstance||requested.state!==state))setRequested(null);},[requested,snapshot.serverInstance,state]);
  // One click for everything: the service re-reads and re-checks every installation and starts only verified newer
  // versions, so a ready batch from the removed review flow is never reopened. Manual updates restart open sessions once
  // their work finishes; there is no per-click choice.
  const request=async(command:AppCommand)=>{
    if(blocked||!installed||busy.current)return;
    busy.current=true;setPending(true);
    const sent={server:snapshot.serverInstance,state};
    try{if(await act(command))setRequested(sent);}
    finally{busy.current=false;setPending(false);}
  };
  return <section className="stack" data-catalog-bulk="" data-bulk-stage={batch?.stage??'idle'} data-bulk-id={batch?.id} data-bulk-revision={batch?.revision}>
    <div className="cluster">
      <Button data-action="catalog-check-all" disabled={blocked||!installed} onClick={()=>void request({kind:'catalog-check-all'})}>{active||requested?t('업데이트 확인 중','Checking updates'):t('업데이트 확인','Update check')}</Button>
      {available>0&&<Button data-action="catalog-update-all" tone="primary" data-update-count={available} disabled={blocked} onClick={()=>void request({kind:'catalog-update-all',paneSessions:'restart-all'})}>{t(`전체 업데이트 ${available}`,`Update all ${available}`)}</Button>}
    </div>
    <p className="muted">{t('전체 설치를 확인하며 검색에 영향받지 않습니다. 진행과 결과는 각 CLI 카드에 표시합니다.','Checks all installations regardless of search. Progress and results stay on each CLI card.')}</p>
  </section>;
}
