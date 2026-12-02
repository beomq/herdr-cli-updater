import { expect, test } from 'bun:test';
import { renderToStaticMarkup } from 'react-dom/server';
import type { AppSnapshot } from '../src/app/types';
import type { CatalogCheck, CatalogEntry } from '../src/app/catalog-types';
import type { CatalogUpdateJob } from '../src/app/catalog-updates';
import type { CatalogBulk } from '../src/app/catalog-bulk';
import type { Installation } from '../src/protocol';
import { CatalogDashboardRow, catalogUpdateAction } from './catalog-dashboard';
import { engineUpdateAction } from './dashboard';
import { Surface } from './app';

const entry=(fields:Partial<CatalogEntry>={}):CatalogEntry=>({id:'codex',name:'Codex',description:{ko:'',en:''},executable:'codex',sourceUrl:'https://example.test',method:'npm',availability:'installable',reason:null,
  installed:{path:'/fixture/codex',version:'1.0.0',managed:false},...fields});
const check=(status:CatalogCheck['status'],latestVersion:string|null='2.0.0'):CatalogCheck=>({status,latestVersion,checkedAt:10,failure:status==='failed'?'latest_network':null});
// Plans record the installed version and the checked latest they were made against.
const job=(stage:CatalogUpdateJob['stage'],fields:Partial<CatalogUpdateJob>={}):CatalogUpdateJob=>({id:'job-'+stage,requestId:'request',catalogId:'codex',revision:1,stage,target:{kind:'owned',target:'/fixture',executable:'/fixture/codex',fingerprint:'fingerprint',preserve:[]},createdAt:0,updatedAt:0,beforeVersion:'1.0.0',checkedVersion:'2.0.0',installedVersion:null,failure:null,...fields});
const snapshot=(catalog:CatalogEntry,fields:Partial<AppSnapshot>={}):AppSnapshot=>({revision:1,service:'ready',failure:null,installations:[],managed:[],external:[],operations:[],policies:[],observedAt:1,catalog:[catalog],...fields});
const row=(catalog:CatalogEntry,jobs:readonly CatalogUpdateJob[]=[],disabled=false)=>renderToStaticMarkup(<CatalogDashboardRow entry={catalog} snapshot={snapshot(catalog,{catalogUpdates:[...jobs]})} act={async()=>true} disabled={disabled} sessions={null} history={null} automation={null}/>);
const updateButton=(markup:string)=>{const found=markup.match(/<button[^>]*data-action="update"[^>]*>/g)??[];expect(found).toHaveLength(1);return found[0]!;};
const attribute=(tag:string,name:string)=>tag.match(new RegExp(`${name}="([^"]*)"`))?.[1]??null;

test('every catalog check and job state maps to one deterministic update action and reason code',()=>{
  const cases:[CatalogEntry,readonly CatalogUpdateJob[],string,string|null][]=[
    [entry(),[],'update','not_checked'],
    [entry({lastCheck:check('checking',null)}),[],'update','checking'],
    [entry({lastCheck:check('available')}),[],'update',null],
    [entry({lastCheck:check('current','1.0.0')}),[],'update','current'],
    [entry({lastCheck:check('ahead','0.9.0')}),[],'update','ahead'],
    [entry({lastCheck:check('unknown','nightly')}),[],'update','not_comparable'],
    [entry({lastCheck:check('failed',null)}),[],'update','check_failed'],
    [entry({lastCheck:check('unsupported',null)}),[],'update','unsupported'],
    [entry({updateSupport:{kind:'unsupported',reason:'self_update_only'},lastCheck:check('available')}),[],'update','unsupported'],
    [entry({inventoryStatus:'checking',lastCheck:check('available')}),[],'update','inventory_checking'],
    [entry({inventoryStatus:'failed',lastCheck:check('available')}),[],'update','inventory_failed'],
    [entry({installed:null,lastCheck:check('available')}),[],'update','no_selected_installation'],
    [entry({lastCheck:check('available')}),[job('ready')],'update',null],
    [entry({lastCheck:check('current','1.0.0')}),[job('updating')],'progress',null],
    [entry({lastCheck:check('available')}),[job('ready'),job('uncertain')],'inspect',null],
  ];
  for(const [catalog,jobs,kind,reason] of cases)expect(catalogUpdateAction(catalog,jobs)).toEqual({kind,reason} as never);
});

test('no ready plan, old or matching, changes the update action; the current check alone decides it',()=>{
  const failed={path:'/fixture/codex',version:null,versionStatus:'failed',managed:false} as const;
  const other={kind:'owned',target:'/other',executable:'/other/codex',fingerprint:'fingerprint',preserve:[]} as const;
  const cases:readonly (readonly [string,CatalogEntry,CatalogUpdateJob,string,string|null])[]=[
    ['current, plan made before an older install',entry({installed:{path:'/fixture/codex',version:'0.18.12',managed:false},lastCheck:check('current','0.18.12')}),job('ready',{beforeVersion:'0.16.4',checkedVersion:null}),'update','current'],
    ['current, plan for the same version',entry({installed:{path:'/fixture/codex',version:'1.3.0',managed:false},lastCheck:check('current','1.3.0')}),job('ready',{beforeVersion:'1.3.0',checkedVersion:null}),'update','current'],
    ['ahead',entry({lastCheck:check('ahead','0.9.0')}),job('ready'),'update','ahead'],
    ['not comparable',entry({lastCheck:check('unknown','nightly')}),job('ready'),'update','not_comparable'],
    ['latest check failed',entry({lastCheck:check('failed',null)}),job('ready'),'update','check_failed'],
    ['latest check running',entry({lastCheck:check('checking',null)}),job('ready'),'update','checking'],
    ['latest not checked',entry(),job('ready'),'update','not_checked'],
    ['installed version failed, recorded plan',entry({installed:failed,lastCheck:check('unknown','2.1.306')}),job('ready',{beforeVersion:'2.1.303',checkedVersion:'2.1.304'}),'update','not_comparable'],
    ['installed version failed, plan without a version',entry({installed:failed,lastCheck:check('unknown','2.0.0')}),job('ready',{beforeVersion:null}),'update','not_comparable'],
    ['plan checked an older latest',entry({lastCheck:check('available','2.1.0')}),job('ready'),'update',null],
    ['plan from another installed version',entry({lastCheck:check('available')}),job('ready',{beforeVersion:'0.9.0'}),'update',null],
    ['plan for another selected installation',entry({selectedInstallationId:'copy-a',lastCheck:check('available')}),job('ready',{installationId:'copy-b'}),'update',null],
    ['plan for another executable',entry({lastCheck:check('available')}),job('ready',{target:other}),'update',null],
    ['matching plan',entry({lastCheck:check('available')}),job('ready'),'update',null],
  ];
  expect(cases.map(([name,catalog,plan])=>({name,...catalogUpdateAction(catalog,[plan])})))
    .toEqual(cases.map(([name,,,kind,reason])=>({name,kind,reason})) as never);
});

test('current and ahead rows show a disabled status control and their own state instead of an old plan',()=>{
  const label=(markup:string)=>markup.match(/<button[^>]*data-action="update"[^>]*>([^<]*)<\/button>/)?.[1]??null;
  const stage=(markup:string)=>markup.match(/data-card-stage="([^"]*)"/)?.[1]??null;
  const offer=label(row(entry({lastCheck:check('available')})));
  const observed:unknown[]=[],expected:unknown[]=[];
  for(const [status,latest] of [['current','1.0.0'],['ahead','0.9.0']] as const)for(const plans of [[],[job('ready',{checkedVersion:null})]]){
    const markup=row(entry({lastCheck:check(status,latest)}),plans);
    const tag=updateButton(markup);
    observed.push({status,plans:plans.length,kind:attribute(tag,'data-update-kind'),reason:attribute(tag,'data-reason'),disabled:attribute(tag,'aria-disabled'),offersUpdate:label(markup)===offer,stage:stage(markup)});
    expected.push({status,plans:plans.length,kind:'update',reason:status,disabled:'true',offersUpdate:false,stage:status});
  }
  expect(observed).toEqual(expected);
});

test('a ready plan, or a ready item outside a running batch, never shows the card as waiting on the user',()=>{
  const available=entry({lastCheck:check('available')});
  const item:CatalogBulk['items'][number]={catalogId:'codex',name:'Codex',beforeVersion:'1.0.0',latestVersion:'2.0.0',status:'ready',reason:null,jobId:'job-ready',jobRevision:1};
  const stage=(catalogBulk?:CatalogBulk)=>renderToStaticMarkup(<CatalogDashboardRow entry={available} snapshot={snapshot(available,{catalogUpdates:[job('ready')],catalogBulk})} act={async()=>true} disabled={false} sessions={null} history={null} automation={null}/>).match(/data-card-stage="([^"]*)"/)?.[1]??null;
  // Only a running batch queues a planned item; otherwise the card shows the check, with Update as the offer.
  expect([stage(),stage({id:'batch',revision:1,stage:'ready',items:[item]}),stage({id:'batch',revision:2,stage:'updating',items:[item]})])
    .toEqual(['available','available','ready']);
});

test('completed bulk checks follow the selected installation even when both copies have the same version',()=>{
  const previous:CatalogBulk['items'][number]={catalogId:'codex',name:'Codex',beforeVersion:'1.0.0',latestVersion:'2.0.0',status:'available',reason:null,jobId:null,jobRevision:null};
  const selected=entry({selectedInstallationId:'copy-b',installed:{path:'/copy-b/codex',version:'1.0.0',managed:false}});
  const render=(catalog:CatalogEntry,item=previous)=>{
    const catalogBulk:CatalogBulk={id:'finished',revision:2,stage:'completed',items:[item]};
    return renderToStaticMarkup(<CatalogDashboardRow entry={catalog} snapshot={snapshot(catalog,{catalogBulk})} act={async()=>true} disabled={false} sessions={null} history={null} automation={null}/>);
  };
  for(const status of ['available','current','ahead','unknown','unsupported','failed'] as const){
    const markup=render(selected,{...previous,status,reason:'old_selection_reason'});
    expect(attribute(markup,'data-card-stage')).toBe('unchecked');
    expect(markup).toContain('data-evidence="latest">—');
    expect(markup).not.toContain('old_selection_reason');
  }
  for(const status of ['available','current','failed','unsupported'] as const){
    const lastCheck={...check(status),failure:status==='failed'||status==='unsupported'?'new_selection_reason':null};
    const markup=render({...selected,lastCheck});
    expect(attribute(markup,'data-card-stage')).toBe(status);
    if(lastCheck.failure)expect(markup).toContain(lastCheck.failure);
  }
  const planFailure={...previous,status:'failed' as const,reason:'target_in_use',planBinding:JSON.stringify(['copy-b','/copy-b/codex',null,'1.0.0'])};
  const checked={...selected,lastCheck:check('available')};
  const failedPlan=render(checked,planFailure);
  expect(attribute(failedPlan,'data-card-stage')).toBe('available');
  expect(failedPlan).toContain('data-plan-failure="target_in_use"');
  expect(failedPlan).toContain('target_in_use</code>');
  expect(render(selected,planFailure)).toContain('data-plan-failure="target_in_use"');
  expect(render({...checked,selectedInstallationId:'copy-a'},planFailure)).not.toContain('target_in_use');
  expect(render({...checked,installed:{...checked.installed!,identityPath:'/new/codex'}},planFailure)).not.toContain('target_in_use');
  expect(render(checked,{...previous,status:'failed',reason:'target_in_use'})).not.toContain('target_in_use');
  const historicalInstall=render(selected,{...previous,status:'failed',jobId:'old-install',reason:'update_target_changed'});
  expect(attribute(historicalInstall,'data-card-stage')).toBe('failed');
  expect(historicalInstall).toContain('update_target_changed');
});

test('update stays discoverable for blocked states but only an available check can start an update',()=>{
  for(const status of ['current','ahead','unknown','failed','checking'] as const){
    const tag=updateButton(row(entry({lastCheck:check(status)})));
    expect(attribute(tag,'aria-disabled')).toBe('true');
    expect(attribute(tag,'data-reason')).not.toBeNull();
    expect(tag).not.toContain('disabled=""');
  }
  const ready=updateButton(row(entry({lastCheck:check('available')})));
  expect(attribute(ready,'aria-disabled')).toBeNull();
  expect(attribute(ready,'data-reason')).toBeNull();
  const offline=updateButton(row(entry({lastCheck:check('available')}),[],true));
  expect(attribute(offline,'data-reason')).toBe('service_unavailable');
});

test('blocked update reasons are announced through aria-describedby',()=>{
  const markup=row(entry());
  const described=attribute(updateButton(markup),'aria-describedby')?.split(' ')??[];
  expect(described).toHaveLength(2);
  for(const id of described)expect(markup).toContain(`id="${id}"`);
});

test('latest check is a separate control from update',()=>{
  const markup=row(entry({lastCheck:check('failed',null)}));
  const checks=markup.match(/<button[^>]*data-action="catalog-check"[^>]*>/g)??[];
  expect(checks).toHaveLength(1);
  expect(checks[0]).not.toContain('disabled');
});

test('installed and latest evidence render in separate cells and unknown latest is never the installed version',()=>{
  const evidence=(markup:string,name:string)=>markup.match(new RegExp(`data-evidence="${name}"[^>]*>([^<]*)<`))?.[1];
  const unchecked=row(entry());
  expect(evidence(unchecked,'installed')).toBe('1.0.0');
  expect(evidence(unchecked,'latest')).toBe('—');
  expect(evidence(row(entry({lastCheck:check('failed',null)})),'latest')).toBe('—');
  expect(evidence(row(entry({lastCheck:check('available','2.0.0')})),'latest')).toBe('2.0.0');
  expect(evidence(row(entry({lastCheck:check('current','1.0.0')})),'latest')).toBe('1.0.0');
});

const engine=(fields:Partial<Installation>={}):Installation=>({installationId:'engine-omo',family:'omo',channel:'stable',executableRealpath:'/engine/omo.js',resourcesFingerprint:'fingerprint',resources:[],
  owner:{kind:'package',manager:'bun',packageName:'omo-ai',prefix:'/engine'},installedVersion:{kind:'known',version:'3.0.0'},
  lastCheck:{checkedAt:10,result:{kind:'update-available',installedVersion:'3.0.0',availableVersion:'3.1.0',checkedAt:10}},...fields});

test('engine update actions keep their own reason codes and never claim latest from a failed check',()=>{
  expect(engineUpdateAction(engine(),[])).toEqual({kind:'update',reason:null});
  expect(engineUpdateAction(engine({lastCheck:null}),[])).toEqual({kind:'update',reason:'not_checked'});
  expect(engineUpdateAction(engine({lastCheck:{checkedAt:10,result:{kind:'unavailable',failure:{code:'network'} as never,checkedAt:10}}}),[])).toEqual({kind:'update',reason:'check_failed'});
  expect(engineUpdateAction(engine({owner:{kind:'unknown',reason:'unverified_owner'}}),[])).toEqual({kind:'update',reason:'owner_unverified'});
  expect(engineUpdateAction(engine({family:'codex'}),[])).toEqual({kind:'update',reason:'unsupported'});
});

test('a family row keeps catalog and engine-only routes distinct inside one CLI entry',()=>{
  const catalog=entry({id:'omo',name:'OmO',executable:'omo',installed:{path:'/catalog/omo',version:'2.0.0',managed:false}});
  const markup=renderToStaticMarkup(<Surface snapshot={snapshot(catalog,{installations:[engine()]})} view="updates" onView={()=>{}} act={async()=>true} disabled={false}/>);
  expect(markup.match(/data-catalog-id="omo"/g)).toHaveLength(1);
  expect(markup.match(/data-engine-installation="engine-omo"/g)).toHaveLength(1);
  const family=markup.slice(markup.indexOf('data-catalog-id="omo"'));
  expect(family).toContain('data-engine-installation="engine-omo"');
  expect(markup).toContain('data-route="catalog"');
  expect(markup).toContain('data-route="engine"');
  expect(markup.match(/data-action="update"/g)).toHaveLength(2);
});

test('engine-only installations without a catalog row remain actionable on the update view',()=>{
  const markup=renderToStaticMarkup(<Surface snapshot={{...snapshot(entry()),catalog:[],installations:[engine()]}} view="updates" onView={()=>{}} act={async()=>true} disabled={false}/>);
  const tag=updateButton(markup);
  expect(attribute(tag,'data-reason')).toBeNull();
  expect(markup).toContain('data-action="check"');
});

type Node={readonly attrs:Record<string,string>;readonly children:Node[]};
const parse=(markup:string):Node=>{
  const root:Node={attrs:{},children:[]};const stack=[root];
  new HTMLRewriter().on('*',{element(element){
    const node:Node={attrs:Object.fromEntries(element.attributes),children:[]};
    stack.at(-1)!.children.push(node);
    if(!element.selfClosing&&element.canHaveContent){stack.push(node);element.onEndTag(()=>{stack.pop();});}
  }}).transform(markup);
  return root;
};
const all=(node:Node,match:(node:Node)=>boolean,stop:(node:Node)=>boolean=()=>false):Node[]=>node.children.flatMap(child=>[...(match(child)?[child]:[]),...(stop(child)?[]:all(child,match,stop))]);
const isRoute=(node:Node)=>'data-catalog-id' in node.attrs||'data-engine-installation' in node.attrs;
const targetOf=(section:Node)=>{
  const own=all(section,()=>true,isRoute);
  const button=own.find(node=>node.attrs['data-action']==='update');
  const target=own.find(node=>'data-update-target' in node.attrs);
  if(!button||!target)throw new Error('update control without target');
  expect(button.attrs['aria-describedby']?.split(' ')).toContain(target.attrs['id']!);
  return target.attrs['data-update-target'];
};

test('switching the selected catalog installation changes the visible update target',()=>{
  const copy=(id:string)=>({id,catalogId:'omo' as const,manager:'bun' as const,root:'/copies/'+id,packageName:'omo-ai',path:`/copies/${id}/omo`,identityPath:`/copies/${id}/omo`,isDefault:false,receiptId:null,version:'1.0.0'});
  const render=(selected:string)=>parse(row(entry({id:'omo',name:'OmO',installations:[copy('a'),copy('b')],selectedInstallationId:selected,installed:{path:`/copies/${selected}/omo`,version:'1.0.0',managed:false},lastCheck:check('available')})));
  const family=(root:Node)=>all(root,node=>node.attrs['data-catalog-id']==='omo')[0]!;
  const a=targetOf(family(render('a')));
  const b=targetOf(family(render('b')));
  expect(a).toBe('/copies/a/omo');
  expect(b).toBe('/copies/b/omo');
});

test('two same-package engine routes nest in one family row with distinct visible targets',()=>{
  const catalog=entry({id:'omo',name:'OmO',executable:'omo',installed:{path:'/catalog/omo',version:'2.0.0',managed:false}});
  const markup=renderToStaticMarkup(<Surface snapshot={snapshot(catalog,{installations:[engine({installationId:'omo-a',executableRealpath:'/engine/omo-a'}),engine({installationId:'omo-b',executableRealpath:'/engine/omo-b'})]})} view="updates" onView={()=>{}} act={async()=>true} disabled={false}/>);
  const root=parse(markup);
  const family=all(root,node=>node.attrs['data-catalog-id']==='omo');
  expect(family).toHaveLength(1);
  const routes=all(family[0]!,node=>'data-engine-installation' in node.attrs,isRoute);
  expect(routes.map(route=>route.attrs['data-engine-installation'])).toEqual(['omo-a','omo-b']);
  expect(routes.map(targetOf)).toEqual(['/engine/omo-a','/engine/omo-b']);
  expect(targetOf(family[0]!)).toBe('/catalog/omo');
  const outside=all(root,node=>'data-engine-installation' in node.attrs,node=>'data-catalog-id' in node.attrs);
  expect(outside).toHaveLength(0);
});

test('primary navigation exposes updates, sessions and history with Add CLI as an explicit entry',()=>{
  const markup=renderToStaticMarkup(<Surface snapshot={snapshot(entry())} view="updates" onView={()=>{}} act={async()=>true} disabled={false}/>);
  const nav=markup.match(/<nav[\s\S]*?<\/nav>/)?.[0]??'';
  expect([...nav.matchAll(/data-view="([^"]+)"/g)].map(match=>match[1])).toEqual(['updates','sessions','history']);
  expect(markup).toContain('data-action="add-cli"');
  const add=renderToStaticMarkup(<Surface snapshot={snapshot(entry())} view="add" onView={()=>{}} act={async()=>true} disabled={false}/>);
  expect(add).toContain('data-action="back-to-updates"');
  expect(add.match(/<nav[\s\S]*?<\/nav>/)?.[0]).toMatch(/data-view="updates" aria-current="page"/);
});
