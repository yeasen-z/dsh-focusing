import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { normalizeSettings } from '../lib/settings.mjs';
import { normalizeInterfacePreferences, sidebarFontCss } from '../lib/interface-preferences.mjs';

const source = fs.readFileSync(process.env.FOCUSING_CLIENT_FILE || new URL('../lib/client.js', import.meta.url), 'utf8');
function harness() {
  let definition, Workbench;
  const mounted = new Map(), mountedById = new Map(), cleanup = [], storage = new Map(), dictionary = {}, opened = [];
  const hooks = []; let index = 0, effectIndex = 0; const effectDeps = [], effectCleanup = [], pending = [];
  const React = {
    createElement: (type, props, ...children) => ({ type, props: props || {}, children }), Fragment: 'Fragment',
    useState: initial => { const i=index++; if (!(i in hooks)) hooks[i]=typeof initial==='function'?initial():initial; return [hooks[i], value => { hooks[i]=typeof value==='function'?value(hooks[i]):value; }]; },
    useRef: initial => { const i=index++; return hooks[i] ??= { current: initial }; },
    useEffect: (fn, deps) => { const i=effectIndex++; if (!effectDeps[i] || deps.some((v,j)=>v!==effectDeps[i][j])) { effectDeps[i]=deps; pending.push(()=>{effectCleanup[i]?.();effectCleanup[i]=fn();}); } },
  };
  vm.runInNewContext(source, { window: { __ModuleLoader__: {load:d=>definition=d}, localStorage: {getItem:k=>storage.get(k),setItem:(k,v)=>storage.set(k,v)}, addEventListener(){},removeEventListener(){} }, console, AbortController, URLSearchParams, setTimeout,clearTimeout,fetch:async()=>({json:async()=>({ok:true,settings:{}})}) });
  const api=definition.factory(()=>React);
  api.apply({get:n=>n==='uiWorkspace'?{openSession:id=>opened.push(id)}:undefined,
    effect:fn=>{const dispose=fn();if(typeof dispose==='function')cleanup.push(dispose);return dispose;},
    locale:{bind:()=>k=>dictionary[k]||k,register:(_ns,lang,dict)=>{if(lang==='zh')Object.assign(dictionary,dict);return()=>{};},subscribe:()=>()=>{}},
    slots:{inject:(_name,fn)=>{const dispose=fn();if(typeof dispose==='function')cleanup.push(dispose);return dispose;},register:(options,component)=>{const entry={options,component};mounted.set(options.name,entry);mountedById.set(options.id||options.key||options.name,entry);if(options.name==='focusing.panel.body')Workbench=component;return()=>{mountedById.delete(options.id||options.key||options.name);if(mounted.get(options.name)===entry)mounted.delete(options.name);};}},
  });
  return { Workbench, mounted, mountedById, opened, storage, dictionary, hooks,
    render:(component,props,attach)=>{index=0;effectIndex=0;const tree=component(props);attach?.(tree);while(pending.length)pending.shift()();return tree;},
    dispose:()=>{effectCleanup.forEach(fn=>fn?.());cleanup.reverse().forEach(fn=>fn());},
  };
}
function nodes(node,predicate,out=[]) { if(Array.isArray(node))node.forEach(n=>nodes(n,predicate,out));else if(node&&typeof node==='object'){if(predicate(node))out.push(node);nodes(node.children||[],predicate,out);}return out; }

test('interface settings keep the native workspace sidebar by default and sanitize size',()=>{
   assert.deepEqual(normalizeInterfacePreferences(),{themeEnabled:true,themeId:'focusing',sidebarFontEnabled:false,sidebarFontSize:14,recentTabsEnabled:true,workspaceSidebarEnabled:false,legacyReportsEnabled:false,nativeHistoryToolsEnabled:true,focusingAskHidden:true});
  const saved=normalizeSettings({sidebarFontEnabled:true,sidebarFontSize:18,recentTabsEnabled:true});
  assert.equal(saved.sidebarFontSize,18);assert.equal(saved.recentTabsEnabled,true);
  const disabled=normalizeSettings({...saved,sidebarFontEnabled:false});
  assert.equal(disabled.sidebarFontEnabled,false);assert.equal(disabled.recentTabsEnabled,true);assert.equal(disabled.sidebarFontSize,18);
  assert.equal(normalizeSettings({sidebarFontSize:999}).sidebarFontSize,20);
  assert.equal(normalizeSettings({sidebarFontSize:NaN,sidebarFontEnabled:'true'}).sidebarFontSize,14);
 });
 test('the Theme switch turns the complete visual layer on or off',()=>{
   assert.match(source,/className:'fws-theme-card'/);assert.match(source,/cur\.themeEnabled!==false/);
   assert.match(source,/\.fws-theme-switch span\{display:block;width:16px;height:16px/,'the switch thumb renders inside a real-sized pill track');
   assert.match(source,/acceptInterfacePreferences\(b\.settings,\{applyTheme:false\}\)/);
   assert.match(source,/settingsSavedRestart/);
   assert.equal(normalizeInterfacePreferences({themeEnabled:true}).themeId,'focusing');
   assert.deepEqual(normalizeInterfacePreferences({themeEnabled:false}),{themeEnabled:false,themeId:'dashboard',sidebarFontEnabled:false,sidebarFontSize:14,recentTabsEnabled:true,workspaceSidebarEnabled:false,legacyReportsEnabled:false,nativeHistoryToolsEnabled:true,focusingAskHidden:true});
   assert.deepEqual(normalizeInterfacePreferences({themeId:'compact'}).themeId,'focusing');
 });
test('a saved Theme change waits for the next plugin load',()=>{
  const env=harness(),f=env.Workbench.interfaceFeatures;
  assert.equal(env.mounted.has('conversation.header.leading'),true);
  f.accept({themeEnabled:false});
  assert.equal(env.mounted.has('conversation.header.leading'),false);
  f.accept({themeEnabled:true},{applyTheme:false});
  assert.equal(env.mounted.has('conversation.header.leading'),false,'the open page keeps its active Theme');
  f.accept({themeEnabled:true});
  assert.equal(env.mounted.has('conversation.header.leading'),true,'the next plugin load applies the saved Theme');
});
test('saved checkbox values mount only their own feature and unload removes both',()=>{
  const env=harness(), f=env.Workbench.interfaceFeatures;
  assert.equal(env.mountedById.has('focusing-sidebar-font'),false);
  assert.equal(env.mounted.has('conversation.header.leading'),true);
  f.accept({sidebarFontEnabled:true,sidebarFontSize:18});
  assert.equal(env.mountedById.has('focusing-sidebar-font'),true);assert.equal(env.mounted.has('conversation.header.leading'),true);
  assert.match(env.mountedById.get('focusing-sidebar-font').component().children.join(''),/font-size: 18px/);
  f.accept({recentTabsEnabled:true});
  assert.equal(env.mountedById.has('focusing-sidebar-font'),false);assert.equal(env.mounted.has('conversation.header.leading'),true);
  f.accept({});assert.equal(env.mounted.has('conversation.header.leading'),true);
  f.accept({recentTabsEnabled:true,sidebarFontEnabled:true});env.dispose();
  assert.equal(env.mountedById.has('focusing-sidebar-font'),false);assert.equal(env.mounted.has('conversation.header.leading'),false);
});
test('native chrome launcher toggles between the current session and Focusing',()=>{
  const env=harness();const entry=env.mountedById.get('focusing-window-launcher');
  assert.ok(entry);let panel=null,opened=0,returned=0;
  const props={...entry.options.inject(),usePanelInfo:f=>f({activePanelId:panel}),open:()=>{opened++;panel='focusing';},back:()=>{returned++;panel=null;}};
   const render=()=>{const tree=env.render(entry.component,props);return typeof tree?.type==='function'?env.render(tree.type,tree.props):tree;};
  let tree=render();let button=nodes(tree,n=>n.props.className==='focusing-window-launcher')[0];
  assert.equal(button.props.title,'Focusing');button.props.onClick();assert.equal(opened,1);
  tree=render();button=nodes(tree,n=>n.props.className==='focusing-window-launcher')[0];
  assert.equal(button.props.title,'返回会话');assert.equal(button.children[0].type.name,'UndoIcon');button.props.onClick();assert.equal(returned,1);
  tree=render();button=nodes(tree,n=>n.props.className==='focusing-window-launcher')[0];assert.equal(button.props.title,'Focusing');
  panel='plugins';tree=render();assert.equal(nodes(tree,n=>n.props?.className==='focusing-window-launcher').length,0,'the launcher is hidden on other panels so it cannot cover their titles');
  panel=null;tree=render();assert.equal(nodes(tree,n=>n.props?.className==='focusing-window-launcher').length,1,'the launcher returns on conversation pages');
  const css=nodes(tree,n=>n.type==='style')[0].children.join('');
  assert.match(css,/left:var\(--focusing-launcher-left,84px\)/);
  assert.match(css,/div:has\(> \[data-shell-leading\]\) \.focusing-window-launcher\{display:flex\}/);
  assert.match(source,/node\.style\.setProperty\('--focusing-launcher-left'/,'the launcher is placed from the measured native leading seat');
  assert.match(source,/seatRect\.right - frameRect\.left \+ 8/,'the launcher clears the native sidebar opener and new-session controls');
   assert.match(source,/\.focusing-recent-bar\{[^}]*background:transparent/,'inline tabs keep the header background clean');
   assert.match(source,/grid-template-columns:minmax\(0,1fr\) auto auto auto;column-gap:8px;container:focusing-conversation-header \/ inline-size/,'view tabs and native header controls share one row');
   assert.match(source,/\.focusing-recent-track\{[^}]*overflow-x:auto/,'session tabs scroll horizontally within the centre column');
  env.dispose();assert.equal(env.mountedById.has('focusing-window-launcher'),false);
});
test('browser adapter stays identical to backend normalization and scoped CSS',()=>{
  const env=harness(), f=env.Workbench.interfaceFeatures;
  for(const value of [{},{sidebarFontSize:18.5},{sidebarFontSize:Infinity},{sidebarFontEnabled:'true',recentTabsEnabled:true}])assert.equal(JSON.stringify(f.normalize(value)),JSON.stringify(normalizeInterfacePreferences(value)));
  for(const size of [12,14,20,Infinity])assert.equal(f.sidebarFontCss(size),sidebarFontCss(size));
  assert.doesNotMatch(sidebarFontCss(18),/\bbody\b|html\s*\{/);
  assert.match(sidebarFontCss(18),/\.kB3qhq_root \.JoiKIa_title/);
});
test('sidebar navigation creates editor tabs immediately, without seeding history or evicting open tabs',()=>{
  const env=harness();env.Workbench.interfaceFeatures.accept({recentTabsEnabled:true});
  env.storage.set('dsh-focusing.recent-session-tabs.v1',JSON.stringify(['unopened']));
  const entry=env.mounted.get('conversation.header.leading');
  let list={phase:'pending',byId:{a:{title:'Alpha',retainedBy:{mainView:1}},unopened:{title:'Unopened'}}};
  const props={...entry.options.inject(),useSessions:selector=>selector(list)};
  const render=()=>{env.render(entry.component,props);return env.render(entry.component,props);};
  let tree=render();
  assert.deepEqual(nodes(tree,n=>n.props.className==='focusing-recent-open').map(n=>n.props.title),['Alpha']);
  for(let i=0;i<15;i++){
    const byId=Object.fromEntries(Object.entries(list.byId).map(([id,row])=>[id,{...row,retainedBy:{}}]));
    byId['s'+i]={title:'Session '+i,retainedBy:{mainView:1}};
    list={phase:'ready',byId};tree=render();
  }
  const buttons=nodes(tree,n=>n.props.className==='focusing-recent-open');
  assert.equal(buttons.length,1,'temporary navigation keeps one session slot');
  assert.equal(buttons[0].props.title,'Session 14');assert.equal(buttons[0].props['aria-current'],'page');
  buttons[0].props.onClick();assert.deepEqual(env.opened,['s14']);
  assert.ok(env.storage.get('dsh-focusing.open-session-tabs.v2') === undefined || env.storage.get('dsh-focusing.open-session-tabs.v2') === '[]','temporary labels do not seed the persistent tab list');
});

test('topbar positioning does not depend on native conversation view tabs',()=>{
  const env=harness();env.Workbench.interfaceFeatures.accept({recentTabsEnabled:true});
  const entry=env.mounted.get('conversation.header.leading');
  const props={...entry.options.inject(),useSessions:f=>f({phase:'ready',byId:{}})};
  const tree=env.render(entry.component,props);
  const css=nodes(tree,n=>n.type==='style')[0].children.join('');
  assert.match(css,/header:has\(\[data-conversation-header-leading\] \.focusing-recent-seat\)\{padding-top:0;grid-template-columns:minmax\(0,1fr\)\}/);
  assert.match(css,/grid-template-columns:minmax\(0,1fr\) auto auto auto;column-gap:8px/,'view tabs and native header controls share one row');
  assert.match(css,/:is\(\[class\$="_titleRow"\],\[class\*="_titleRow "\]\)/,'the native title row joins the header grid');
  assert.match(css,/:is\(\[class\$="_titleCluster"\],\[class\*="_titleCluster "\]\)\{display:contents\}/,'title controls become header grid items');
  assert.match(css,/:is\(\[class\$="_headerActions"\],\[class\*="_headerActions "\]\)\{grid-column:2;grid-row:3;justify-self:end/,'preset and IDE controls sit on the view-tab row, right aligned');
  assert.match(css,/:is\(\[class\$="_tabs"\],\[class\*="_tabs "\]\)\{grid-column:1;grid-row:3;/,'view tabs stay on the left of that same row');
  assert.equal(tree.props.className,'focusing-recent-seat','the header keeps a seat for the row');
  assert.equal(nodes(tree,n=>n.props.className==='focusing-recent-bar').length,1,'without a portal the bar stays inline');
  env.dispose();
});
test('topbar groups session tabs by workspace with Edge-like collapsible group labels',()=>{
  const env=harness();
  env.storage.set('dsh-focusing.open-session-tabs.v2',JSON.stringify(['b1','a1','b2','a2','u1']));
  env.Workbench.interfaceFeatures.accept({recentTabsEnabled:true});
  const entry=env.mounted.get('conversation.header.leading');
  const list={phase:'ready',byId:{
    a1:{title:'A1',retainedBy:{mainView:1}},a2:{title:'A2'},
    b1:{title:'B1',running:true},b2:{title:'B2'},
    u1:{title:'U1'},
  }};
  const workspaces={items:[
    {workspaceId:'wa',title:'Alpha',path:'/work/alpha',sessionIds:['a1','a2']},
    {workspaceId:'wb',title:'Beta',path:'/work/beta',sessionIds:['b1','b2']},
  ],archivedSessionIds:[]};
  const props={...entry.options.inject(),useSessions:f=>f(list),useWorkspaces:f=>f(workspaces),usePanelInfo:f=>f({activePanelId:null})};
  const render=()=>env.render(entry.component,props);

  const blocks=env.Workbench.interfaceFeatures.groupRecentTabsByWorkspace(['b1','a1','b2','a2','u1'],list,workspaces);
  assert.deepEqual(Array.from(blocks,b=>b.key),['ws:wb','ws:wa','ungrouped']);
  assert.deepEqual(Array.from(blocks[0].ids),['b1','b2']);
  assert.deepEqual(Array.from(blocks[1].ids),['a1','a2']);
  assert.deepEqual(env.Workbench.interfaceFeatures.groupRecentTabsByWorkspace(['x'],{byId:{x:{title:'X',cwd:'/work/alpha/'}}},{items:workspaces.items.map(w=>({...w,sessionIds:[]}))})[0].workspaceId,'wa','cwd fallback joins the matching workspace');

  let tree=render();
  let groups=nodes(tree,n=>typeof n.props.className==='string'&&n.props.className.startsWith('focusing-ws-group'));
  assert.deepEqual(groups.map(g=>g.props['data-workspace-group']),['wb','wa']);
  assert.deepEqual(nodes(groups[0],n=>n.props.className==='focusing-recent-open').map(n=>n.props.title),['B1','B2'],'B tabs cluster together even when opened apart');
  assert.deepEqual(nodes(groups[1],n=>n.props.className==='focusing-recent-open').map(n=>n.props.title),['A1','A2']);
  assert.equal(nodes(tree,n=>n.props.className==='focusing-recent-open').length,5,'ungrouped tabs stay visible without a label pill');
  const colors=groups.map(g=>g.props.style['--ws-color']);
  assert.notEqual(colors[0],colors[1]);

  nodes(tree,n=>n.props.className==='focusing-ws-label')[0].props.onClick();
  tree=render();
  groups=nodes(tree,n=>typeof n.props.className==='string'&&n.props.className.startsWith('focusing-ws-group'));
  assert.equal(nodes(groups[0],n=>n.props.className==='focusing-ws-label')[0].props['aria-expanded'],'false');
  assert.equal(nodes(groups[0],n=>n.props.className==='focusing-recent-open').length,0,'collapsed group hides its background tabs');
  assert.equal(nodes(groups[0],n=>n.props.className==='focusing-ws-activity').length,1,'collapsed group keeps a running indicator');
  assert.ok(env.storage.get('dsh-focusing.recent-tab-groups-collapsed.v1').includes('ws:wb'));

  nodes(tree,n=>n.props.className==='focusing-ws-label')[1].props.onClick();
  tree=render();
  groups=nodes(tree,n=>typeof n.props.className==='string'&&n.props.className.startsWith('focusing-ws-group'));
  assert.equal(nodes(groups[1],n=>n.props.className==='focusing-recent-open').map(n=>n.props.title).join(','),'A1','active session stays visible inside a collapsed group');
  assert.equal(nodes(groups[1],n=>n.props.className==='focusing-ws-count')[0].children[0],'1');

  nodes(tree,n=>n.props.className==='focusing-ws-label')[0].props.onClick();
  tree=render();
  assert.equal(nodes(tree,n=>n.props.className==='focusing-recent-open').length,4,'reopening one group keeps the other group collapsed');
  nodes(tree,n=>n.props.className==='focusing-ws-label')[1].props.onClick();
  tree=render();
  assert.equal(nodes(tree,n=>n.props.className==='focusing-recent-open').length,5,'reopening both groups restores every tab');
  env.dispose();
});
test('session labels are temporary on first open, pin on double click or new activity, and close individually',()=>{
  const env=harness();env.Workbench.interfaceFeatures.accept({recentTabsEnabled:true});
  const entry=env.mounted.get('conversation.header.leading');
  let list={phase:'ready',byId:{a:{title:'Alpha',running:false,retainedBy:{mainView:1}}}};
  const props={...entry.options.inject(),useSessions:f=>f(list)};
  const render=()=>env.render(entry.component,props);
  let tree=render();
  let bar=nodes(tree,n=>n.props.className==='focusing-recent-bar')[0];
  assert.equal(tree.props.className,'focusing-recent-seat');
  tree=render();
  let tab=nodes(tree,n=>n.props.className==='focusing-recent-tab')[0];
  assert.equal(tab.props['data-temporary'],'true');
  tab.props.onDoubleClick();
  tree=render();tab=nodes(tree,n=>n.props.className==='focusing-recent-tab')[0];
  assert.equal(tab.props['data-temporary'],'false');
  list={phase:'ready',byId:{a:{title:'Alpha',running:false},b:{title:'Beta',running:false,retainedBy:{mainView:1}}}};
  tree=render();tree=render();
  const tabs=nodes(tree,n=>n.props.className==='focusing-recent-tab');
  assert.equal(tabs.filter(n=>n.props['data-temporary']==='false').length,1,'the earlier tab stays pinned');
  assert.equal(tabs.filter(n=>n.props['data-temporary']==='true').length,1,'the new session replaces the old temporary slot');
  list={phase:'ready',byId:{a:{title:'Alpha',running:false},b:{title:'Beta',running:true,retainedBy:{mainView:1}}}};
  tree=render();tree=render();
  assert.equal(nodes(tree,n=>n.props.className==='focusing-recent-tab'&&n.props['data-temporary']==='false').length,2,'new activity pins the current session');
  assert.doesNotMatch(source,/setTimeout\([^\n]*temporary/,'temporary labels remain until replaced or pinned');
  nodes(tree,n=>n.props.className==='focusing-recent-close')[0].props.onClick();
  tree=render();assert.equal(nodes(tree,n=>n.props.className==='focusing-recent-open').length,1);
  env.dispose();
});
test('the tab bar portals into the frame overlay so the right column cannot clip it',()=>{
  assert.doesNotMatch(source,/data-focusing-tabs-floating/,'no old floating state left behind');
  assert.doesNotMatch(source,/focusing-tabs-bottom/,'the right panel offset is a static token, not JS-measured');
  const tabsBody=source.slice(source.indexOf('function RecentSessionTabs('),source.indexOf('// Focusing workspace experience layer'));
  assert.match(tabsBody,/querySelector\?\.\(':scope > \[data-shell-overlay\]'\)/,'the frame overlay is the portal target');
  assert.match(tabsBody,/createPortal\(h\('nav', \{ \.\.\.barProps, 'data-overlay': '' \}, track\), topbarHost\)/,'the bar portals above every column');
  assert.match(tabsBody,/column\.getBoundingClientRect\(\)\.left - frame\.getBoundingClientRect\(\)\.left/,'the conversation column left edge drives the fixed header and bar');
  assert.match(tabsBody,/getComputedStyle\(column\)\.display === 'contents'/,'display:contents slot wrappers are skipped before measuring');
  assert.match(tabsBody,/document\.documentElement\.style\.setProperty\('--focusing-header-left'/,'the header left offset is published');
  assert.match(tabsBody,/document\.documentElement\.style\.setProperty\('--focusing-header-h'/,'the measured header height drives the right-panel offset');
  assert.doesNotMatch(tabsBody,/requestAnimationFrame|setInterval/,'the bar follows the grid without a polling loop');
  const env=harness();env.Workbench.interfaceFeatures.accept({recentTabsEnabled:true});
  const entry=env.mounted.get('conversation.header.leading');
  const props={...entry.options.inject(),useSessions:f=>f({phase:'ready',byId:{a:{title:'Alpha'}}})};
  const tree=env.render(entry.component,props);
  assert.equal(tree.props.className,'focusing-recent-seat');
  assert.equal(nodes(tree,n=>n.props.className==='focusing-recent-bar').length,1,'the bar renders directly inside its header seat');
  assert.equal(nodes(tree,n=>n.props['data-floating']!==undefined).length,0,'no floating positioning props');
  env.dispose();
});
test('the top bar is the outermost layer and the right sidebar opens beneath it',()=>{
  assert.match(source,/:root\{--focusing-topbar-h:44px\}/,'one height token defines the top bar');
  assert.match(source,/\.focusing-recent-bar\[data-overlay\]\{[^}]*position:absolute;[^}]*left:var\(--focusing-topbar-left,0px\);right:0;[^}]*background:var\(--dsw-alias-bg-base\);/,'the portaled bar spans to the window edge above the right column');
  assert.doesNotMatch(source,/^\.focusing-recent-bar\[data-overlay\]\{[^}]*border-bottom/m,'normal mode adds no extra rule under the tabs');
  assert.match(source,/\.focusing-recent-bar\{[^}]*padding:9px 8px 3px;/,'tabs are 32px tall centred on the native leading-control line (centre 25px)');
  assert.match(source,/\.focusing-recent-tab button\{[^}]*font-size:14px/,'session tab labels are larger than the old 13px');
  assert.match(source,/\$\{HEADER_WITH_SESSION_TABS\}\{padding-top:0;grid-template-columns:minmax\(0,1fr\)\}/,'the session header keeps native flow layout');
  assert.match(source,/\$\{HEADER_WITH_SESSION_TABS\}\{position:fixed;top:var\(--dsh-windows-titlebar-height,0px\);left:var\(--focusing-header-left,0px\);right:0;width:auto;z-index:14\}/,'the whole header spans the window above the right column');
  assert.match(source,/div:has\(> \[data-slot='conversation\.header'\]\):has\(\[data-conversation-header-leading\] \.focusing-recent-seat\)\{padding-top:var\(--focusing-header-h,84px\);box-sizing:border-box\}/,'the conversation root reserves the fixed header height through the slot outlet wrapper');
  assert.match(source,/\[data-rightbar-col\] \[data-sidebar-right-panel='push'\]\{top:var\(--focusing-header-h,84px\)\}/,'the right panel starts below the whole session header');
  assert.match(source,/document\.documentElement\.style\.setProperty\('--focusing-header-h', `\$\{height\}px`\)/,'the full header height is published for the right panel');
  assert.doesNotMatch(source,/\[data-rightbar-col\]:has\([^)]*\)::before\{/,'no synthetic band above the right column');
  assert.doesNotMatch(source,/anchor-name|anchor\(/,'no cross-column anchor dependency');
  assert.doesNotMatch(source,/data-sidebar-right-panel='fullscreen'\]\{top:/,'fullscreen right panels keep native geometry');
  assert.match(source,/\$\{HEADER_WITH_TABS\} \$\{headerPart\('headerActions'\)\}\{grid-column:2;grid-row:3;justify-self:end/,'native header controls share the view-tab row');
  assert.match(source,/\$\{HEADER_WITH_TABS\} \$\{headerPart\('tabs'\)\}\{grid-column:1;grid-row:3;box-sizing:border-box;min-height:40px/,'view tabs stay flexible on the left');
});
test('dsh-remote IDE mode stays below the top bar',()=>{
  assert.match(source,/const NOT_IDE = 'html:not\(:has\(\[data-rw-ide-shell\]\)\)';/,'the IDE shell is detected with :has');
  assert.match(source,/html:has\(\[data-conversation-header-leading\] \.focusing-recent-seat\) \[data-rw-ide-shell\]\{top:calc\(var\(--dsh-windows-titlebar-height,0px\) \+ var\(--focusing-topbar-h\)\)\}/,'the IDE shell starts below the top bar');
  assert.match(source,/html:has\(\[data-rw-ide-shell\]\) \[data-rw-ide-header\]\{display:none!important\}/,'the redundant IDE title bar is hidden');
  assert.match(source,/html:has\(\[data-rw-ide-shell\]\) \.focusing-recent-bar\[data-overlay\]\{left:0;padding-left:84px\}/,'the bar spans the full window');
  assert.match(source,/html:has\(\[data-rw-ide-shell\]\) \.focusing-recent-bar\[data-overlay\]\{border-bottom:0\.5px solid var\(--dsw-alias-border-l3\);box-shadow:0 1px 2px/,'a rule separates the top bar from the IDE panes');
  assert.match(source,/html:has\(\[data-rw-ide-shell\]\) \[data-rw-ide-chat\] \[data-rw-ide-toggle\]\{display:inline-flex!important\}/,'the normal IDE 模式 toggle stays available in the chat header');
  assert.match(source,/\[data-rw-ide-chat\] header\[data-window-drag\] div:has\(>\[data-slot="conversation\.session\.header\.actions"\]\),html:has\(\[data-rw-ide-shell\]\) \[data-rw-ide-chat\] header\[data-window-drag\] div:has\(>\[data-slot="conversation\.session\.header\.utilities"\]\)\{display:flex!important;flex-wrap:wrap!important/,'the IDE chat pane always shows its tools like the normal mode');
  assert.match(source,/html:has\(\[data-rw-ide-shell\]\) \[data-shell-leading\],html:has\(\[data-rw-ide-shell\]\) \.focusing-window-launcher\{display:none!important\}/,'native leading controls and the launcher stand down in IDE mode');
  assert.match(source,/html:has\(\[data-rw-ide-shell\]\) \[data-rw-ide-chat\] header\[data-window-drag\] nav\{display:none!important\}/,'the chat pane drops its redundant title nav');
  assert.match(source,/html:has\(\[data-rw-ide-shell\]\) \[data-rw-ide-chat\] header\[data-window-drag\]\{display:flex!important;flex-direction:row!important;flex-wrap:wrap!important;/,'the chat header lays tools beside the tabs and wraps when needed');
  assert.match(source,/html:has\(\[data-rw-ide-shell\]\) \[data-rw-ide-chat\] header\[data-window-drag\] div:has\(>\[data-conversation-tabs\]\)\{order:1;width:auto!important;flex:1 1 auto!important;margin:0!important;min-height:30px!important\}/,'view tabs come first on the left');
  assert.match(source,/header\[data-window-drag\] div:has\(>\[data-conversation-header-corner\]\)\{order:2;display:flex!important;flex-wrap:wrap!important/,'tools take the right side and wrap below tabs when narrow');
  assert.match(source,/\$\{NOT_IDE\} \$\{HEADER_WITH_SESSION_TABS\}\{position:fixed;/,'the full-width fixed header stands down while the IDE is active');
  assert.match(source,/\$\{NOT_IDE\} div:has\(> \[data-slot='conversation\.header'\]\):has\(\[data-conversation-header-leading\] \.focusing-recent-seat\)\{padding-top:/,'the conversation root drops the header padding while the IDE is active');
  const tabsBody=source.slice(source.indexOf('function RecentSessionTabs('),source.indexOf('// Focusing workspace experience layer'));
  assert.match(tabsBody,/if \(document\.querySelector\('\[data-rw-ide-shell\]'\)\) return;/,'measurements pause while the IDE shell is active');
  assert.match(tabsBody,/document\.querySelector\('\[data-rw-ide-chat\] \[data-rw-ide-toggle\] span'\)/,'the IDE toggle label is located while the IDE is open');
  assert.match(tabsBody,/document\.querySelector\('\[data-rw-ide-exit\]'\)\?\.textContent\?\.trim\(\)/,'the localized exit label is taken from dsh-remote');
  assert.match(tabsBody,/if \(wanted && span\.textContent !== wanted\) span\.textContent = wanted;/,'the IDE toggle shows the exit label while the IDE is active');
});
test('IDE mode is blocked when dsh-remote is unverified or its DOM contract is missing',()=>{
  assert.match(source,/const ROUTE_IDE_COMPAT = '\/api\/dsh-focusing\.ide-compat';/,'the compatibility endpoint is defined');
  assert.match(source,/function installIdeCompatibilityGuard\(\)/,'a runtime guard is installed with the top bar');
  assert.match(source,/fetch\(ROUTE_IDE_COMPAT, \{ credentials: 'same-origin' \}\)/,'the guard asks the Host for the installed dsh-remote version');
  assert.match(source,/if \(versionBlocked \|\| blocked \|\| !preflight\(\)\)/,'incompatible clicks are prevented before entering IDE mode');
  assert.match(source,/const header = select\('\[data-phase\] header\[data-window-drag\]'\);/,'the conversation header shape is part of the contract');
  assert.match(source,/const chat = select\('\[data-rw-ide-chat\]'\);/,'the IDE chat marker is verified after entry');
  assert.match(source,/parseFloat\(shellStyle\.top\)/,'the IDE shell offset is verified to sit below the top bar');
  assert.match(source,/disposeIdeGuard = installIdeCompatibilityGuard\(\);/,'the guard follows the top bar lifetime');
});
test('closing the active tab selects its neighbour; closing the last returns to Focusing',()=>{
  const env=harness();env.storage.set('dsh-focusing.open-session-tabs.v2',JSON.stringify(['a','b']));
  env.Workbench.interfaceFeatures.accept({recentTabsEnabled:true});
  const entry=env.mounted.get('conversation.header.leading');let panel=null,closedLast=0;
  let list={phase:'ready',byId:{a:{title:'Alpha'},b:{title:'Beta',retainedBy:{mainView:1}}}};
  const props={...entry.options.inject(),closeLast:()=>{closedLast++;panel='focusing';},usePanelInfo:f=>f({activePanelId:panel}),useSessions:f=>f(list)};
  const render=()=>{env.render(entry.component,props);return env.render(entry.component,props);};
  let tree=render();nodes(tree,n=>n.props.className==='focusing-recent-close')[1].props.onClick();
  assert.deepEqual(env.opened,['a']);assert.equal(list.byId.b.title,'Beta');
  list={phase:'ready',byId:{a:{title:'Alpha',retainedBy:{mainView:1}},b:{title:'Beta'}}};
  tree=render();nodes(tree,n=>n.props.className==='focusing-recent-close')[0].props.onClick();
  tree=render();assert.equal(closedLast,1);assert.equal(nodes(tree,n=>n.props.className==='focusing-recent-open').length,0);
  panel=null;tree=render();assert.deepEqual(nodes(tree,n=>n.props.className==='focusing-recent-open').map(n=>n.props.title),['Alpha'],'same session reopens after returning from the home panel');
});
test('interface settings use independent checkboxes and show the size only when checked',()=>{
  const env=harness();
  // SettingsDialog starts with locale tick, selected page, saved settings and edit state.
  env.hooks.push(0,'interface',{themeEnabled:false,themeId:'dashboard',sidebarFontEnabled:false,sidebarFontSize:14,recentTabsEnabled:false},null);
  const props={t:k=>env.dictionary[k]||k,subscribeLocale:()=>()=>{},open:false};
  let tree=env.render(env.Workbench.SettingsDialog,props);
   let checks=nodes(tree,n=>n.type==='input'&&n.props.type==='checkbox');
    assert.equal(checks.length,6);assert.equal(checks.every(check=>check.props.checked===false),true);
   const themeSwitch=nodes(tree,n=>n.props.role==='switch')[0];
   assert.equal(themeSwitch.props['aria-checked'],'false');
   themeSwitch.props.onClick();tree=env.render(env.Workbench.SettingsDialog,props);
   assert.equal(nodes(tree,n=>n.props.role==='switch')[0].props['aria-checked'],'true');
   assert.equal(nodes(tree,n=>n.props.type==='range').length,0);
    checks[0].props.onChange({target:{checked:true}});tree=env.render(env.Workbench.SettingsDialog,props);
    assert.equal(nodes(tree,n=>n.props.type==='range').length,1);
    checks=nodes(tree,n=>n.type==='input'&&n.props.type==='checkbox');assert.equal(checks[0].props.checked,true);assert.equal(checks.slice(1).every(check=>check.props.checked===false),true);
});

test('subagents and archived sessions are excluded from restored and current tabs without seeding history',()=>{
  for(const cached of [[],['child','orphan','activeChild','old']]){
    const env=harness();
    env.storage.set('dsh-focusing.open-session-tabs.v2',JSON.stringify([...cached,...(cached.length?['archived']:[])]));
    env.Workbench.interfaceFeatures.accept({recentTabsEnabled:true});
    const entry=env.mounted.get('conversation.header.leading');
    const list={phase:'ready',byId:{
      child:{title:'Child',parentId:'old',updatedAt:90},
      orphan:{title:'Orphan',origin:'subagent',updatedAt:100},
      activeChild:{title:'Active child',parentId:'old',retainedBy:{mainView:1},updatedAt:110},
      old:{title:'Old',updatedAt:10},recent:{title:'Recent',updatedAt:20},
      archived:{title:'Archived',updatedAt:120},
    }};
    const props={...entry.options.inject(),useWorkspaces:f=>f({archivedSessionIds:['archived']}),useSessions:selector=>selector(list)};
    const first=env.render(entry.component,props);
    assert.equal(nodes(first,n=>n.props.className==='focusing-recent-open').some(n=>/Child|Orphan|Active child/.test(n.props.title)),false,'no cached child flashes before cleanup');
    const tree=env.render(entry.component,props);
    const buttons=nodes(tree,n=>n.props.className==='focusing-recent-open');
    assert.deepEqual(buttons.map(n=>n.props.title),cached.length?['Old']:[]);
    assert.ok(buttons.every(n=>n.props['aria-current']===undefined));
    assert.deepEqual(JSON.parse(env.storage.get('dsh-focusing.open-session-tabs.v2')),cached.length?['old']:[]);
    env.dispose();
  }
});

test('horizontal navigation has no arrow buttons and preserves wheel, trackpad and zoom gestures',()=>{
  const env=harness();env.Workbench.interfaceFeatures.accept({recentTabsEnabled:true});
  const entry=env.mounted.get('conversation.header.leading');
  const list={phase:'ready',byId:{a:{title:'Alpha'},b:{title:'Beta'}}};
  const props={...entry.options.inject(),useSessions:selector=>selector(list)};
  const listeners=new Map();
  const rail={scrollLeft:0,scrollWidth:900,clientWidth:300,children:[],querySelector:()=>null,
    addEventListener:(name,fn,options)=>{listeners.set(name,fn);if(name==='wheel')assert.equal(options.passive,false);},
    removeEventListener:(name,fn)=>{if(listeners.get(name)===fn)listeners.delete(name);}};
  const attach=tree=>{nodes(tree,n=>n.props.className==='focusing-recent-track')[0].props.ref.current=rail;};
  const render=()=>env.render(entry.component,props,attach);
  render();let tree=render();
  assert.equal(nodes(tree,n=>n.props.className==='focusing-recent-scroll').length,0);
  assert.match(nodes(tree,n=>n.type==='style')[0].children.join(''),/scrollbar-width:none/);
  let prevented=0;
  const wheel=values=>listeners.get('wheel')({deltaX:0,deltaY:80,deltaMode:0,ctrlKey:false,preventDefault:()=>prevented++,...values});
  wheel({});assert.equal(rail.scrollLeft,80);assert.equal(prevented,1);
  wheel({deltaMode:1,deltaY:2});assert.equal(rail.scrollLeft,112);
  wheel({deltaX:100,deltaY:1});assert.equal(rail.scrollLeft,112,'native horizontal gesture is left to browser');
  wheel({ctrlKey:true});assert.equal(rail.scrollLeft,112,'pinch/zoom is not hijacked');
  wheel({deltaMode:2,deltaY:1});assert.equal(rail.scrollLeft,412);
  wheel({deltaY:999});assert.equal(rail.scrollLeft,600);
  const atEnd=prevented;wheel({});assert.equal(prevented,atEnd,'vertical page scroll is released at the boundary');
  env.dispose();assert.equal(listeners.size,0,'native listeners are released on unmount');
});

test('restored tabs survive initial loading and follow workspace archive changes independently',()=>{
  const env=harness();env.storage.set('dsh-focusing.open-session-tabs.v2',JSON.stringify(['a','b']));
  env.Workbench.interfaceFeatures.accept({recentTabsEnabled:true});
  const entry=env.mounted.get('conversation.header.leading');
  let list={phase:'pending',byId:{}};let archived=[];
  const props={...entry.options.inject(),useSessions:f=>f(list),useWorkspaces:f=>f({archivedSessionIds:archived})};
  const render=()=>{env.render(entry.component,props);return env.render(entry.component,props);};
  render();assert.deepEqual(JSON.parse(env.storage.get('dsh-focusing.open-session-tabs.v2')),['a','b']);
  list={phase:'ready',byId:{a:{title:'Alpha'},b:{title:'Beta'}}};
  let tree=render();assert.equal(nodes(tree,n=>n.props.className==='focusing-recent-open').length,2);
  archived=['b'];tree=render();
  assert.deepEqual(nodes(tree,n=>n.props.className==='focusing-recent-open').map(n=>n.props.title),['Alpha']);
  assert.deepEqual(JSON.parse(env.storage.get('dsh-focusing.open-session-tabs.v2')),['a']);
});

test('an oversized active title starts at its beginning and manual scrolling stays put',()=>{
  const env=harness();env.Workbench.interfaceFeatures.accept({recentTabsEnabled:true});
  const entry=env.mounted.get('conversation.header.leading');
  const title='A complete session title '.repeat(20);
  const list={phase:'ready',byId:{a:{title,retainedBy:{mainView:1}}}};
  const props={...entry.options.inject(),useSessions:f=>f(list)};
  const rail={scrollLeft:0,clientWidth:300,scrollWidth:1300,children:[],addEventListener(){},removeEventListener(){},querySelector:()=>({offsetLeft:100,offsetWidth:1000})};
  const render=()=>env.render(entry.component,props,tree=>{nodes(tree,n=>n.props.className==='focusing-recent-track')[0].props.ref.current=rail;});
  render();let tree=render();
  assert.equal(rail.scrollLeft,100,'activation exposes the start, not the end, of a long title');
  assert.equal(nodes(tree,n=>n.props.className==='focusing-recent-open')[0].children[0],title);
  rail.scrollLeft=650;tree=render();
  assert.equal(rail.scrollLeft,650,'ordinary renders do not undo the user’s horizontal scroll');
  env.dispose();
});

test('status dots follow actual session activity and viewing',()=>{
  const env=harness();env.storage.set('dsh-focusing.open-session-tabs.v2',JSON.stringify(['a','b']));
  env.Workbench.interfaceFeatures.accept({recentTabsEnabled:true});
  const entry=env.mounted.get('conversation.header.leading');
  let list={phase:'ready',byId:{a:{title:'Alpha',running:true,retainedBy:{mainView:1}},b:{title:'Beta',running:true}}};
  const props={...entry.options.inject(),useSessions:f=>f(list)};
  const render=()=>{env.render(entry.component,props);return env.render(entry.component,props);};
   let tree=render();assert.equal(nodes(tree,n=>n.props.className==='focusing-recent-status'&&n.props['data-state']==='running').length,2);
   const firstTab=nodes(tree,n=>n.props.className==='focusing-recent-tab')[0];
   assert.deepEqual(firstTab.children.map(child=>child.props?.className),['focusing-recent-open','focusing-recent-status','focusing-recent-close'],'status dot stays between the title and close button');
  assert.equal(nodes(tree,n=>n.props.className==='focusing-recent-status'&&n.props['data-state']==='unread').length,0);
  list={phase:'ready',byId:{a:{title:'Alpha',running:false,retainedBy:{mainView:1}},b:{title:'Beta',running:false}}};
  tree=render();const dots=nodes(tree,n=>n.props.className==='focusing-recent-status'&&n.props['data-state']==='unread');
  assert.equal(dots.length,1,'only the offscreen completion is unread');assert.equal(dots[0].props.title,'运行完成，尚未查看');
  assert.deepEqual(JSON.parse(env.storage.get('dsh-focusing.session-tab-activity.v1')),{a:{running:false,unread:false},b:{running:false,unread:true}});
  list={phase:'ready',byId:{a:{title:'Alpha',running:false},b:{title:'Beta',running:false,retainedBy:{mainView:1}}}};
  tree=render();assert.equal(nodes(tree,n=>n.props.className==='focusing-recent-status'&&n.props['data-state']==='unread').length,0,'viewing clears the dot');
  assert.equal(JSON.parse(env.storage.get('dsh-focusing.session-tab-activity.v1')).b.unread,false);
  env.dispose();
});

test('pending human approval takes precedence over the running dot',()=>{
  const env=harness();env.storage.set('dsh-focusing.open-session-tabs.v2',JSON.stringify(['a','b']));
  env.Workbench.interfaceFeatures.accept({recentTabsEnabled:true});
  const entry=env.mounted.get('conversation.header.leading');
  const list={phase:'ready',byId:{a:{title:'Alpha',running:true,retainedBy:{mainView:1}},b:{title:'Beta',running:true}}};
  let statuses=new Map([['b',{running:true,pendingInteraction:{kind:'approval',key:'approval:1',sessionId:'b'},completionUnread:false}]]);
  const props={...entry.options.inject(),useSessions:f=>f(list),useSessionStatus:f=>f(statuses)};
  const render=()=>{env.render(entry.component,props);return env.render(entry.component,props);};
  let tree=render();let badges=nodes(tree,n=>n.props.className==='focusing-recent-status'&&n.props['data-state']==='approval');
  assert.equal(badges.length,1);assert.equal(badges[0].props['aria-label'],'待批准');
  assert.equal(nodes(tree,n=>n.props.className==='focusing-recent-status'&&n.props['data-state']==='running').length,1);
  statuses=new Map();tree=render();
  assert.equal(nodes(tree,n=>n.props.className==='focusing-recent-status'&&n.props['data-state']==='approval').length,0);
  assert.equal(nodes(tree,n=>n.props.className==='focusing-recent-status'&&n.props['data-state']==='running').length,2);
  env.dispose();
});

test('a completion observed on reload remains unread until its tab is opened',()=>{
  const env=harness();env.storage.set('dsh-focusing.open-session-tabs.v2',JSON.stringify(['a']));
  env.storage.set('dsh-focusing.session-tab-activity.v1',JSON.stringify({a:{running:true,unread:false}}));
  env.Workbench.interfaceFeatures.accept({recentTabsEnabled:true});
  const entry=env.mounted.get('conversation.header.leading');
  let list={phase:'ready',byId:{a:{displayTitle:'Full fallback title',running:false}}};
  const props={...entry.options.inject(),useSessions:f=>f(list)};
  env.render(entry.component,props);let tree=env.render(entry.component,props);
  assert.equal(nodes(tree,n=>n.props.className==='focusing-recent-status'&&n.props['data-state']==='unread').length,1);
  assert.equal(nodes(tree,n=>n.props.className==='focusing-recent-open')[0].children[0],'Full fallback title');
  list={phase:'ready',byId:{a:{title:'Full fallback title',running:false,retainedBy:{mainView:1}}}};
  env.render(entry.component,props);tree=env.render(entry.component,props);
  assert.equal(nodes(tree,n=>n.props.className==='focusing-recent-status'&&n.props['data-state']==='unread').length,0);
  env.dispose();
});
