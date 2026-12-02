import { afterAll, beforeAll, expect, test } from 'bun:test';
import { chromium } from 'playwright-core';
import type { Browser, Page } from 'playwright-core';
import type { AppSnapshot } from '../src/app/types';
import type { CatalogCheck, CatalogEntry, CatalogId } from '../src/app/catalog-types';
import type { CatalogUpdateJob } from '../src/app/catalog-updates';
import { commandsSent, reviewSnapshot, serveReviewApp } from './app-review.fixture';

let browser:Browser;
let app:Awaited<ReturnType<typeof serveReviewApp>>;
beforeAll(async()=>{
  app=await serveReviewApp(reviewSnapshot());
  const executablePath=process.env['PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH'];
  browser=await chromium.launch({headless:true,...(executablePath?{executablePath}:{channel:'chrome'})});
});
afterAll(async()=>{await browser?.close();await app?.close();});
async function open(snapshot=reviewSnapshot()) {
  app.reset(snapshot);
  const page=await browser.newPage();await page.goto(app.url);
  await page.locator('[data-engine-installation="engine"]').waitFor();await app.connected();return page;
}
async function engineHistory(page:Page) {
  const row=page.locator('[data-engine-installation="engine"]');
  await row.getByRole('button',{name:'Details',exact:true}).click();
  await row.getByRole('tab',{name:'History',exact:true}).click();
  await row.getByRole('button',{name:'Run update',exact:true}).click();
  return page.locator('.app-dialog[open]');
}
async function publish(page:Page,next:AppSnapshot) {
  // Subscribe before sending SSE, then observe actual React output, not transport receipt.
  await page.evaluate(next=>new Promise<void>((resolve,reject)=>{
    const timer=setTimeout(()=>{observer.disconnect();reject(new Error('App did not render SSE snapshot'));},5000);
    const observer=new MutationObserver(()=>{if([...document.querySelectorAll('[data-evidence="installed"]')].some(node=>node.textContent==='9.0.0')){clearTimeout(timer);observer.disconnect();resolve();}});
    observer.observe(document,{subtree:true,childList:true,characterData:true,attributes:true});
    void fetch('/fixture/publish',{method:'POST',body:JSON.stringify(next)});
  }),next);
}
for(const policy of [undefined,'keep','restart-idle','restart-all'] as const)test('actual App engine policy and confirmation preserve '+(policy??'absent keep default'),async()=>{
  const page=await open(reviewSnapshot(policy));try{
    const row=page.locator('[data-engine-installation="engine"]');
    await row.getByRole('button',{name:'Details',exact:true}).click();await row.getByRole('tab',{name:'Automation',exact:true}).click();
    expect(await row.locator('input[name="pane-sessions"]').count()).toBe(0);
    await row.getByRole('tab',{name:'History',exact:true}).click();await row.getByRole('button',{name:'Run update',exact:true}).click();
    const response=page.waitForResponse(response=>response.url().endsWith('/api/command'));
    await page.getByRole('button',{name:'Approve update to this version',exact:true}).click();await response;
    expect(app.actionCommands).toEqual([{kind:'confirm',operationId:'ready-engine',revision:1,sessions:[],restart:false,paneSessions:policy??'keep'}]);
  }finally{await page.close();}
});
for(const change of ['server-and-executable','server','executable','resources','operation-installation','revision','before-version','target-version','installed-version'] as const)test('actual App engine review rejects SSE '+change+' drift',async()=>{
  const initial=reviewSnapshot();const page=await open(initial);try{
    const dialog=await engineHistory(page);
    const next:AppSnapshot={...initial,revision:2,
      serverInstance:change.startsWith('server')?'server-b':'server-a',
      catalog:initial.catalog?.map(row=>({...row,installed:{path:'/catalog/codex',version:'9.0.0',managed:false}}))??[],
      installations:initial.installations.map(row=>({...row,installedVersion:change==='installed-version'?{kind:'known',version:'9.0.0'}:row.installedVersion,
        executableRealpath:change.includes('executable')?'/changed/omo':row.executableRealpath,
        resourcesFingerprint:change==='resources'?'resource-b':row.resourcesFingerprint})),
      operations:initial.operations.map(row=>({...row,installationId:change==='operation-installation'?'other':row.installationId,
        revision:change==='revision'?2:row.revision,beforeVersion:change==='before-version'?'9.0.0':row.beforeVersion,targetVersion:change==='target-version'?'3.0.0':row.targetVersion})),
    };
    await publish(page,next);
    const approve=dialog.getByRole('button',{name:'Approve update to this version',exact:true});expect(await approve.isDisabled()).toBe(true);
    await approve.evaluate((button:HTMLButtonElement)=>button.click());expect(app.actionCommands).toEqual([]);
  }finally{await page.close();}
});
test('actual App CLI detail keeps OTHER active jobs outside displayed history',async()=>{
  const page=await open();try{
    const row=page.locator('[data-catalog-id="codex"]');await row.getByRole('button',{name:'Details',exact:true}).click();await row.getByRole('tab',{name:'History',exact:true}).click();
    expect(await row.locator('[data-update-job="active-omo"]').count()).toBe(0);
    const recover=row.locator('[data-action="catalog-update-reconcile"]');expect(await recover.isDisabled()).toBe(true);
    expect(await recover.getAttribute('data-reason')).toBe('update_in_progress');
    await recover.evaluate((button:HTMLButtonElement)=>button.click());expect(app.actionCommands).toEqual([]);
  }finally{await page.close();}
});
test('actual App open detail recovery rejects another family starting over SSE',async()=>{
  const initial=reviewSnapshot();const idle={...initial,catalogUpdates:(initial.catalogUpdates??[]).filter(job=>job.id!=='active-omo')};
  const page=await open(idle);try{
    const row=page.locator('[data-catalog-id="codex"]');await row.getByRole('button',{name:'Details',exact:true}).click();await row.getByRole('tab',{name:'History',exact:true}).click();
    await row.locator('[data-action="catalog-update-reconcile"]').click();
    await publish(page,{...initial,revision:2,installations:initial.installations.map(row=>({...row,installedVersion:{kind:'known',version:'9.0.0'}}))});
    const confirm=page.locator('[data-action="catalog-update-recover-confirm"]');expect(await confirm.isDisabled()).toBe(true);
    await confirm.evaluate((button:HTMLButtonElement)=>button.click());expect(app.actionCommands).toEqual([]);
  }finally{await page.close();}
});
test('actual App stored legacy missing pane policy remains restart-idle',async()=>{
  const initial=reviewSnapshot();const page=await open({...initial,policies:[{installationId:'engine',mode:'check',intervalMinutes:60,lastCheckedAt:null,nextCheckAt:null,waitingReason:null}]});try{
    const dialog=await engineHistory(page);
    expect(await dialog.locator('input[name="pane-sessions"]').nth(1).isChecked()).toBe(true);
    const response=page.waitForResponse(response=>response.url().endsWith('/api/command'));
    await dialog.getByRole('button',{name:'Approve update to this version',exact:true}).click();await response;
    expect(app.actionCommands[0]).toMatchObject({kind:'confirm',paneSessions:'restart-idle'});
  }finally{await page.close();}
});
test('actual App explicit dialog choice overrides default keep',async()=>{
  const page=await open();try{
    const dialog=await engineHistory(page);await dialog.locator('input[name="pane-sessions"]').nth(2).check();
    const response=page.waitForResponse(response=>response.url().endsWith('/api/command'));
    await dialog.getByRole('button',{name:'Approve update to this version',exact:true}).click();await response;
    expect(app.actionCommands).toEqual([{kind:'confirm',operationId:'ready-engine',revision:1,sessions:[],restart:false,paneSessions:'restart-all'}]);
  }finally{await page.close();}
});

function catalogReviewSnapshot(mode:'recovery'|'update'):AppSnapshot {
  const initial=reviewSnapshot();
  return {...initial,catalog:initial.catalog?.map(entry=>({...entry,
    installed:{path:'/catalog/codex',identityPath:'/catalog/codex.js',version:mode==='recovery'?'1.8.0':'1.0.0',managed:false,checkedAt:1000},
    installations:[{id:'copy-a',catalogId:'codex',manager:'npm',root:'/catalog',packageName:'@openai/codex',path:'/catalog/codex',identityPath:'/catalog/codex.js',receiptId:null,isDefault:true,version:mode==='recovery'?'1.8.0':'1.0.0',checkedAt:1000}],
    lastCheck:{status:'available',latestVersion:'2.0.0',checkedAt:1000,failure:null},
  }))??[],catalogUpdates:initial.catalogUpdates?.filter(job=>job.id==='uncertain-codex').map(job=>({...job,stage:mode==='recovery'?'uncertain':'ready',checkedVersion:'2.0.0'}))??[]};
}
async function openRecoveryReview(page:Page) {
  const row=page.locator('[data-catalog-id="codex"]');
  await row.getByRole('button',{name:'Details',exact:true}).click();
  await row.getByRole('tab',{name:'History',exact:true}).click();
  await row.locator('[data-action="catalog-update-reconcile"]').click();
  return page.locator('[data-action="catalog-update-recover-confirm"]');
}
const timestampOnly=(initial:AppSnapshot):AppSnapshot=>({...initial,revision:2,
  installations:initial.installations.map(row=>({...row,installedVersion:{kind:'known',version:'9.0.0'}})),
  catalog:initial.catalog?.map(row=>({...row,installed:row.installed&&{...row.installed,checkedAt:2000},installations:row.installations?.map(copy=>({...copy,checkedAt:2000}))??[]}))??[],
});
const drifts=['identity','source','version','selection','server','job'] as const;
const drifted=(initial:AppSnapshot,change:(typeof drifts)[number]):AppSnapshot=>({...initial,revision:2,serverInstance:change==='server'?'server-b':'server-a',
  installations:initial.installations.map(row=>({...row,installedVersion:{kind:'known',version:'9.0.0'}})),
  catalog:initial.catalog?.map(row=>({...row,selectedInstallationId:change==='selection'?'copy-b':row.selectedInstallationId??null,
    installed:row.installed&&{...row.installed,identityPath:change==='identity'?'/changed/codex.js':row.installed.identityPath??row.installed.path,version:change==='version'?'1.9.0':row.installed.version},
    installations:row.installations?.map(copy=>({...copy,packageName:change==='source'?'other-package':copy.packageName}))??[],
  }))??[],catalogUpdates:initial.catalogUpdates?.map(job=>({...job,revision:change==='job'?9:job.revision}))??[],
});
/** One click carries the catalog id only: no plan, revision or per-click session choice leaves the page. */
const oneClick={kind:'catalog-update',catalogId:'codex',paneSessions:'restart-all'} as const;
async function clickUpdate(page:Page) {
  const response=page.waitForResponse(response=>response.url().endsWith('/api/command'));
  await page.locator('[data-catalog-id="codex"] [data-action="update"]').click();await response;
}
test('actual App recovery review survives timestamp-only inventory refresh',async()=>{
  const initial=catalogReviewSnapshot('recovery');const page=await open(initial);try{
    const confirm=await openRecoveryReview(page);
    expect(await page.locator('[data-review="before"]').textContent()).toBe('1.0.0');
    expect(await page.locator('[data-review="current"]').textContent()).toBe('1.8.0');
    expect(await page.locator('[data-review="checked-latest"]').textContent()).toBe('2.0.0');
    expect(await page.locator('[data-review="checked-at"]').count()).toBe(0);
    await publish(page,timestampOnly(initial));
    expect(await confirm.isDisabled()).toBe(false);
    const response=page.waitForResponse(response=>response.url().endsWith('/api/command'));
    await confirm.click();await response;
    expect(app.actionCommands).toEqual([{kind:'catalog-update-recover',jobId:'uncertain-codex',revision:8,action:'reconcile'}]);
  }finally{await page.close();}
});
test('actual App one-click update survives timestamp-only inventory refresh without any review',async()=>{
  const initial=catalogReviewSnapshot('update');const page=await open(initial);try{
    await publish(page,timestampOnly(initial));
    await clickUpdate(page);
    expect(app.actionCommands).toEqual([oneClick]);
    expect(await page.locator('.app-dialog[open]').count()).toBe(0);
  }finally{await page.close();}
});
for(const change of drifts)test('actual App recovery review blocks '+change+' drift',async()=>{
  const initial=catalogReviewSnapshot('recovery');const page=await open(initial);try{
    const confirm=await openRecoveryReview(page);
    await publish(page,drifted(initial,change));
    expect(await confirm.isDisabled()).toBe(true);
    await confirm.evaluate((button:HTMLButtonElement)=>button.click());
    expect(app.actionCommands).toEqual([]);
  }finally{await page.close();}
});
for(const change of drifts)test('actual App one-click update after '+change+' drift sends no stale plan binding',async()=>{
  const initial=catalogReviewSnapshot('update');const page=await open(initial);try{
    await publish(page,drifted(initial,change));
    // The ready plan bound to the old state is never sent; the service re-reads, re-checks and re-plans by itself.
    await clickUpdate(page);
    expect(app.actionCommands).toEqual([oneClick]);
    expect(await page.locator('.app-dialog[open]').count()).toBe(0);
  }finally{await page.close();}
});
for(const [change,status,latestVersion,reason] of [['current','current','1.0.0','current'],['ahead','ahead','0.9.0','ahead'],['unknown','unknown','nightly','not_comparable'],['failed','failed',null,'check_failed'],['checking','checking',null,'checking'],['newer','available','2.1.0',null]] as const)test('actual App one-click update follows latest check '+change+' drift',async()=>{
  const initial=catalogReviewSnapshot('update');const page=await open(initial);try{
    await publish(page,{...initial,revision:2,
      installations:initial.installations.map(row=>({...row,installedVersion:{kind:'known',version:'9.0.0'}})),
      catalog:initial.catalog?.map(row=>({...row,lastCheck:{status,latestVersion,checkedAt:2000,failure:status==='failed'?'latest_network':null}}))??[],
    });
    const update=page.locator('[data-catalog-id="codex"] [data-action="update"]');
    expect(await update.getAttribute('data-reason')).toBe(reason);
    if(reason===null){await clickUpdate(page);expect(app.actionCommands).toEqual([oneClick]);}
    else{
      // Blocked, not hidden: the control names its reason and a forced click sends nothing.
      expect(await update.getAttribute('aria-disabled')).toBe('true');
      await update.evaluate((button:HTMLButtonElement)=>button.click());
      expect(await commandsSent(page)).toBe(0);
    }
    expect(await page.locator('.app-dialog[open]').count()).toBe(0);
  }finally{await page.close();}
});
test('actual App sends the catalog command, never a plan id, beside several ready plans',async()=>{
  const initial=catalogReviewSnapshot('update');const plan=initial.catalogUpdates?.[0];if(!plan)throw new Error('Fixture missing');
  // The service lists jobs newest first; neither plan is reviewed or confirmed from the page.
  const page=await open({...initial,catalogUpdates:[{...plan,id:'newest-codex',revision:3,createdAt:2,updatedAt:2},{...plan,id:'oldest-codex'}]});try{
    await clickUpdate(page);
    expect(app.actionCommands).toEqual([oneClick]);
    expect(await page.locator('.app-dialog[open]').count()).toBe(0);
  }finally{await page.close();}
});

/** Sanitized from live-state.md: versions, check states and job stages only; paths and ids are fixtures. */
function observedSnapshot():AppSnapshot {
  const cli=(id:CatalogId,name:string,version:string|null,status:CatalogCheck['status'],latestVersion:string):CatalogEntry=>({id,name,description:{ko:'',en:''},executable:id,sourceUrl:'https://example.test/'+id,method:'npm',availability:'installable',reason:null,
    inventoryStatus:'ready',selectedInstallationId:null,installed:{path:'/observed/'+id,version,versionStatus:version===null?'failed':'known',managed:false},lastCheck:{status,latestVersion,checkedAt:1000,failure:null}});
  const job=(catalogId:CatalogId,stage:CatalogUpdateJob['stage'],beforeVersion:string,checkedVersion:string|null,installedVersion:string|null,at:number):CatalogUpdateJob=>({id:catalogId+'-'+stage,requestId:'observed',catalogId,installationId:null,revision:1,stage,
    target:{kind:'npm',target:'/observed',executable:'/observed/'+catalogId,manager:'/fixture/npm',packageName:catalogId,fingerprint:'source-'+catalogId,preserve:[]},beforeVersion,checkedVersion,installedVersion,createdAt:at,updatedAt:at,failure:null});
  return {...reviewSnapshot(),
    catalog:[cli('claude','Claude Code',null,'unknown','2.1.306'),cli('opencode','OpenCode',null,'unknown','1.19.3'),cli('gjc','Gajae Code','0.18.12','current','0.18.12'),cli('pi','Pi','1.3.0','current','1.3.0')],
    // Newest first, as the service lists them; every ready plan predates the current observation.
    catalogUpdates:[job('claude','completed','2.1.303','2.1.304','2.1.304',4),job('opencode','completed','1.19.2','1.19.3','1.19.3',4),job('gjc','completed','0.16.4','0.18.12','0.18.12',3),
      job('pi','ready','1.3.0',null,null,2),job('claude','ready','2.1.303','2.1.304',null,1),job('gjc','ready','0.16.4',null,null,0)]};
}
test('actual App observed rows never offer an old plan and keep latest check as the installed-version retry',async()=>{
  const page=await open(observedSnapshot());try{
    const rows=[['gjc','current','completed'],['pi','current','current'],['claude','not_comparable','completed'],['opencode','not_comparable','completed']] as const;
    const states:unknown[]=[];
    for(const [id] of rows){
      const row=page.locator(`[data-catalog-id="${id}"]`);const update=row.locator('[data-action="update"]');
      states.push({id,kind:await update.getAttribute('data-update-kind'),reason:await update.getAttribute('data-reason'),disabled:await update.getAttribute('aria-disabled'),stage:await row.locator('[data-card-stage]').getAttribute('data-card-stage')});
    }
    expect(states).toEqual(rows.map(([id,reason,stage])=>({id,kind:'update',reason,disabled:'true',stage})));
    for(const [id] of rows)await page.locator(`[data-catalog-id="${id}"] [data-action="update"]`).evaluate((button:HTMLButtonElement)=>button.click());
    expect(await page.locator('.app-dialog[open]').count()).toBe(0);
    expect(await commandsSent(page)).toBe(0);
    expect(app.actionCommands).toEqual([]);
    for(const [id,recorded] of [['claude','2.1.304'],['opencode','1.19.3']] as const){
      const row=page.locator(`[data-catalog-id="${id}"]`);
      expect(await row.locator('[data-evidence="installed"]').textContent()).not.toBe(recorded);
      expect(await row.locator('[data-current-installation-version]').textContent()).not.toBe(recorded);
      const response=page.waitForResponse(response=>response.url().endsWith('/api/command'));
      await row.locator('[data-action="catalog-check"]').click();await response;
    }
    expect(app.actionCommands).toEqual([{kind:'catalog-check',catalogId:'claude'},{kind:'catalog-check',catalogId:'opencode'}]);
  }finally{await page.close();}
});
