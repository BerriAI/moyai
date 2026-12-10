const assert=require('node:assert/strict');
const {before,after,test}=require('node:test');
const {chromium}=require('playwright');
const path=require('node:path');
const fs=require('node:fs/promises');
const {settingsFixture,personalPath,mcpConnection,gatewayConnection}=require('../fixtures/settings.cjs');
let fixture,browser;
before(async()=>{fixture=await settingsFixture();browser=await chromium.launch({headless:true});});
after(async()=>{await browser?.close();await fixture?.close();});
async function open(t,route='personal-slack',width=1440,theme='dark'){
  const page=await browser.newPage({viewport:{width,height:1000},reducedMotion:'reduce'});t.after(()=>page.close());
  const errors=[];page.on('pageerror',e=>errors.push(e.message));t.after(()=>assert.deepEqual(errors,[]));
  await page.addInitScript(theme=>localStorage.setItem('moyai-appearance',theme),theme);
  await page.goto(fixture.base+'/#settings/'+route);
  await page.locator('.ns-content h1').waitFor();
  return page;
}
async function noOverflow(page){
  assert.equal(await page.locator('.ns-content').evaluate(el=>el.scrollWidth<=el.clientWidth),true);
  assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),true);
  const bounds=await page.locator('.ns-connection-card').boundingBox();
  assert.ok(bounds.x>=0&&bounds.x+bounds.width<=page.viewportSize().width);
}
for(const theme of ['dark','light'])for(const width of [1440,768,320])test(`Personal Slack has a legible connected layout at ${width}px in ${theme}`,async t=>{
  fixture.reset();fixture.state.personal.label='Example workspace with a very long account name · alex@example.test';
  const page=await open(t,'personal-slack',width,theme);
  await page.getByText('Connected',{exact:true}).waitFor();
  assert.equal(await page.locator('.ns-notice').count(),0);
  assert.equal(await page.locator('.ns-content button[data-variant="default"]').innerText(),'Start private chat');
  await noOverflow(page);
  if(width<=600)for(const button of await page.locator(".ns-connection-card button").all())assert.ok((await button.boundingBox()).height>=44);
  if(process.env.MOYAI_UI_CAPTURE_DIR){await fs.mkdir(process.env.MOYAI_UI_CAPTURE_DIR,{recursive:true});await page.screenshot({path:path.join(process.env.MOYAI_UI_CAPTURE_DIR,`personal-slack-${width}-${theme}.png`)});}
  await page.getByRole('button',{name:'Disconnect…',exact:true}).click();
  const dialog=page.getByRole('dialog',{name:'Disconnect personal Slack?'});await dialog.waitFor();
  await page.keyboard.press('Escape');await dialog.waitFor({state:'hidden'});
  await page.waitForFunction(()=>document.activeElement?.textContent==='Disconnect…');
});
test('Personal Slack checks, cancels and confirms disconnect, then reconnects through OAuth',async t=>{
  fixture.reset();const page=await open(t);
  await page.getByRole('button',{name:'Check connection',exact:true}).click();await page.getByText('Checked',{exact:true}).waitFor();
  assert.ok(fixture.state.requests.some(r=>r.path===personalPath+'/check'&&r.method==='POST'));
  await page.getByRole('button',{name:'Disconnect…',exact:true}).click();
  await page.getByRole('button',{name:'Cancel',exact:true}).click();assert.ok(!fixture.state.requests.some(r=>r.method==='DELETE'));
  await page.getByRole('button',{name:'Disconnect…',exact:true}).click();
  await page.getByRole('button',{name:'Disconnect personal Slack',exact:true}).click();
  await page.getByText('Not connected',{exact:true}).waitFor();
  await page.getByRole('button',{name:'Connect Slack',exact:true}).click();
  await page.waitForURL('**/?fixture-oauth=1#settings/personal-slack');
  assert.ok(fixture.state.requests.some(r=>r.path===personalPath+'/oauth'&&r.method==='POST'));
});
test('Personal Slack shows actionable failures and retries a failed status load',async t=>{
  fixture.reset();fixture.state.personalError=true;const page=await open(t);
  await page.getByRole('heading',{name:'Unable to load this page'}).waitFor();
  fixture.state.personalError=false;await page.getByRole('button',{name:'Try again'}).click();
  await page.getByText('Connected',{exact:true}).waitFor();fixture.state.checkError=true;
  await page.getByRole('button',{name:'Check connection',exact:true}).click();
  await page.getByRole('alert').filter({hasText:'Reconnect your Slack account'}).waitFor();
  fixture.state.checkError=false;await page.getByRole('button',{name:'Check connection',exact:true}).click();
  await page.getByText('Checked',{exact:true}).waitFor();assert.equal(await page.getByRole('alert').count(),0);
});
for(const scenario of ['expired','shared','unconfigured'])test(`Personal Slack explains ${scenario} setup without implying it is ready`,async t=>{
  fixture.reset();
  if(scenario==='expired')fixture.state.personal.health='error';
  if(scenario==='shared'){fixture.state.individual=false;fixture.state.personal={...fixture.state.personal,available:false,connected:false,health:'absent'};}
  if(scenario==='unconfigured')fixture.state.personal={...fixture.state.personal,connected:false,health:'absent',oauth_configured:false};
  const page=await open(t);
  const text=scenario==='expired'?'Reconnect to restore access.':scenario==='shared'?'Sign in with your individual work account':'Ask a workspace administrator';
  await page.locator('.ns-notice').filter({hasText:text}).waitFor();
  const connect=page.getByRole('button',{name:scenario==='expired'?'Reconnect Slack':'Connect Slack',exact:true});
  assert.equal(await connect.isEnabled(),scenario==='expired');
  if(scenario==='shared')assert.equal(await page.getByRole('button',{name:'Start private chat'}).count(),0);
});
test('Memory opens without routine banners, preserves filtering and pauses without false warnings',async t=>{
  fixture.reset();const page=await open(t,'memory');
  await page.getByRole('heading',{name:'Keep project updates concise'}).waitFor();assert.equal(await page.locator('.ns-notice').count(),0);
  await page.getByRole('searchbox').fill('no match');await page.getByRole('heading',{name:'No matching memories'}).waitFor();
  await page.getByRole('button',{name:'Clear filters',exact:true}).click();
  fixture.state.memory.runtime.background_review=false;
  await page.getByRole('button',{name:'Pause memory',exact:true}).click();await page.getByRole('button',{name:'Resume memory',exact:true}).waitFor();
  assert.equal(await page.locator('.ns-notice').count(),0);
  assert.equal(await page.getByRole('combobox',{name:'How new memories are saved'}).isEnabled(),false);
});
test('Memory reports unavailable enabled features but manual saving is not an error',async t=>{
  fixture.reset();fixture.state.memory.runtime.auto_save=false;fixture.state.memory.preferences.auto_save=false;
  const page=await open(t,'memory');await page.getByRole('heading',{name:'Memory preferences'}).waitFor();assert.equal(await page.locator('.ns-notice').count(),0);
  fixture.state.memory.runtime.recall=false;await page.reload();
  await page.locator('.ns-notice').filter({hasText:'Currently unavailable: Using saved memories.'}).waitFor();
});
for(const width of [1440,768,320])test(`Private memory explains its audience and preserves it when editing at ${width}px`,async t=>{
  fixture.reset();fixture.state.memory.memories[0].source={type:'chat',visibility:'private'};
  const page=await open(t,'memory',width);
  await page.getByText('Private chats only',{exact:true}).waitFor();
  assert.equal(await page.getByText('Across your private chats',{exact:true}).isVisible(),true);
  await page.getByRole('button',{name:'Review & edit Keep project updates concise'}).click();
  const dialog=page.getByRole('dialog',{name:'Edit memory'});await dialog.waitFor();
  assert.equal(await dialog.getByText('This note is used only in your private chats. Editing keeps it private.').isVisible(),true);
  assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),true);
  await page.keyboard.press('Escape');await dialog.waitFor({state:'hidden'});
});
test('Other settings keep useful guidance without internal migration banners',async t=>{
  fixture.reset();const page=await open(t,'skills');
  for(const route of ['skills','admin','secrets','automations','users']){
    await page.goto(fixture.base+'/#settings/'+route);
    await page.locator('.ns-toolbar').first().waitFor();
    assert.equal(await page.locator('.ns-notice').count(),0);
    assert.doesNotMatch(await page.locator('.ns-content').innerText(),/Internal migration|canonical|credentials stay on the server/i);
  }
});

for(const login of [false,true])test(`MCP connections lists a gateway ${login?'sign-in':'key'} connection beside the servers you added`,async t=>{
  fixture.reset();const gateway=gatewayConnection(),own=mcpConnection({id:'own-mcp',name:'Own MCP server'});
  if(login){gateway.policy.gateway_login=true;delete gateway.policy.gateway_discovery;}
  fixture.state.connections=[gateway,own];
  fixture.state.connectionCheck={tool_count:2,tools:[{name:'search_issues',description:'Find issues.'},{name:'create_issue',description:null}]};
  const page=await open(t,'admin');
  const section=page.getByRole('region',{name:'MCP connections',exact:true});
  assert.deepEqual(await section.locator('.ns-record h2').allInnerTexts(),[gateway.name,own.name]);
  assert.deepEqual(await section.locator('.ns-record .ns-badge').allInnerTexts(),['Gateway','Personal']);
  assert.equal(await section.getByRole('button',{name:new RegExp(`^(Edit|Disable|Refresh capabilities) ${gateway.name}$`)}).count(),0);
  assert.equal(await page.getByRole('region',{name:'LiteLLM gateways',exact:true}).getByRole('button',{name:/Check connection/}).count(),0);
  await section.getByRole('button',{name:`Check connection ${gateway.name}`,exact:true}).click();
  const tools=page.getByRole('dialog').getByRole('list',{name:'Available MCP tools',exact:true});await tools.waitFor();
  assert.deepEqual(await tools.locator('code').allInnerTexts(),['search_issues','create_issue']);
});

test('Skills lists gateway skills beside your own, and your own can be added, edited and deleted',async t=>{
  fixture.reset();
  fixture.state.gatewaySkills=[{id:'hub:sql-review',name:'sql-review',description:'Review a query.',scope:'Team gateway',reference:'gateway-hub:sql-review',icon:'sparkles'}];
  const page=await open(t,'skills');
  const hub=page.locator('.ns-record',{hasText:'sql-review'});await hub.waitFor();
  assert.match(await hub.innerText(),/Gateway[\s\S]*From Team gateway · Managed in LiteLLM/);
  assert.equal(await hub.getByRole('button').count(),0);
  await page.getByRole('button',{name:'New skill',exact:true}).click();
  let dialog=page.getByRole('dialog',{name:'New skill',exact:true});
  await dialog.getByLabel('Name',{exact:true}).fill('release-notes');
  await dialog.getByLabel('Description',{exact:true}).fill('Write release notes.');
  await dialog.getByLabel('Instructions',{exact:true}).fill('List the changes.');
  await dialog.getByRole('button',{name:'Save',exact:true}).click();await dialog.waitFor({state:'hidden'});
  const own=page.locator('.ns-record',{hasText:'release-notes'});await own.waitFor();
  const writes=()=>fixture.state.requests.filter(r=>r.path.startsWith('/api/product/skills')&&r.method!=='GET');
  assert.deepEqual(writes()[0].body,{name:'release-notes',description:'Write release notes.',instructions:'List the changes.',scope:'personal'});
  await own.getByRole('button',{name:'Edit release-notes',exact:true}).click();
  dialog=page.getByRole('dialog',{name:'Edit release-notes',exact:true});
  assert.equal(await dialog.getByLabel('Instructions',{exact:true}).inputValue(),'List the changes.');
  await dialog.getByLabel('Instructions',{exact:true}).fill('List the changes and the tests.');
  await dialog.getByRole('button',{name:'Save',exact:true}).click();await dialog.waitFor({state:'hidden'});
  assert.equal(writes()[1].method,'PUT');assert.equal(writes()[1].body.revision,1);assert.equal(writes()[1].body.instructions,'List the changes and the tests.');
  await own.getByRole('button',{name:'Edit release-notes',exact:true}).click();
  dialog=page.getByRole('dialog',{name:'Edit release-notes',exact:true});
  await dialog.getByLabel('Add a supporting file',{exact:true}).fill('references/checklist.md');
  await dialog.getByLabel('New file content',{exact:true}).fill('Run the tests.');
  await dialog.getByRole('button',{name:'Save',exact:true}).click();await dialog.waitFor({state:'hidden'});
  assert.deepEqual(writes()[2].body.supporting_files,{'references/checklist.md':'Run the tests.'});
  await own.getByRole('button',{name:'Edit release-notes',exact:true}).click();
  dialog=page.getByRole('dialog',{name:'Edit release-notes',exact:true});
  const file=dialog.getByLabel('Supporting file references/checklist.md',{exact:true});
  assert.equal(await file.inputValue(),'Run the tests.');
  await file.fill('Run the tests and the linter.');
  await dialog.getByRole('button',{name:'Save',exact:true}).click();await dialog.waitFor({state:'hidden'});
  assert.deepEqual(writes()[3].body.supporting_files,{'references/checklist.md':'Run the tests and the linter.'});
  await own.getByRole('button',{name:'Edit release-notes',exact:true}).click();
  dialog=page.getByRole('dialog',{name:'Edit release-notes',exact:true});
  await dialog.getByLabel('Remove references/checklist.md',{exact:true}).check();
  await dialog.getByRole('button',{name:'Save',exact:true}).click();await dialog.waitFor({state:'hidden'});
  assert.deepEqual(writes()[4].body.supporting_files,{});
  await own.getByRole('button',{name:'Delete release-notes',exact:true}).click();
  await page.getByRole('dialog',{name:'Delete release-notes?',exact:true}).getByRole('button',{name:'Delete',exact:true}).click();
  await own.waitFor({state:'detached'});
  assert.equal(writes()[5].method,'DELETE');
  await page.getByRole('combobox',{name:'Skill scope',exact:true}).click();await page.getByRole('option',{name:'Gateway',exact:true}).click();
  assert.equal(await page.locator('.ns-records .ns-record').count(),1);
});

for(const theme of ['dark','light'])for(const width of [1440,768,320])test(`Skill learning controls preserve scope and revision at ${width}px in ${theme}`,async t=>{
  fixture.reset();const page=await open(t,'skills',width,theme);
  const personal=page.getByRole('checkbox',{name:'Learn personal skills',exact:true});
  const organization=page.getByRole('checkbox',{name:'Learn shared organization skills',exact:true});
  await personal.waitFor();assert.equal(await personal.isChecked(),false);assert.equal(await organization.isChecked(),false);
  await organization.click();
  await page.waitForFunction(()=>document.querySelector('[aria-label="Automatic skill learning"] [role="checkbox"][data-state="checked"]'));
  await page.waitForFunction(()=>!document.querySelector('[aria-label="Automatic skill learning"] [role="checkbox"][disabled]'));
  const write=fixture.state.requests.find(r=>r.method==='PUT'&&r.path.endsWith('/skill-learning/organization'));
  assert.deepEqual(write.body,{enabled:true,revision:0});assert.equal(await personal.isChecked(),false);
  await page.reload();await organization.waitFor();assert.equal(await organization.isChecked(),true);
  assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),true);
  assert.equal(await page.locator('.ns-content').evaluate(el=>el.scrollWidth<=el.clientWidth),true);
  await organization.focus();assert.equal(await organization.evaluate(el=>el===document.activeElement),true);
  if(process.env.MOYAI_UI_CAPTURE_DIR){await fs.mkdir(process.env.MOYAI_UI_CAPTURE_DIR,{recursive:true});await page.screenshot({path:path.join(process.env.MOYAI_UI_CAPTURE_DIR,`skill-learning-${width}-${theme}.png`)});}
});
test('Skill learning respects permissions and recovers from unavailable settings',async t=>{
  fixture.reset();fixture.state.learning.organization.can_manage=false;
  const page=await open(t,'skills');const organization=page.getByRole('checkbox',{name:'Learn shared organization skills'});
  await organization.waitFor();assert.equal(await organization.isEnabled(),false);
  fixture.state.learningError=true;await page.getByRole('button',{name:'Refresh learning status'}).click();
  await page.getByRole('alert').filter({hasText:'Learning settings changed'}).waitFor();
  fixture.state.learningError=false;await page.getByRole('button',{name:'Try again',exact:true}).click();
  await organization.waitFor();assert.equal(await organization.isEnabled(),false);
});

test('Start private chat selects private visibility and normal navigation keeps its public default',async t=>{
  fixture.reset();const page=await open(t);
  await page.getByRole('button',{name:'Start private chat',exact:true}).click();
  await page.getByRole('button',{name:'Private session',exact:true}).waitFor();
  assert.equal(await page.getByRole('button',{name:'Private session',exact:true}).getAttribute('aria-pressed'),'true');
  await page.goto(fixture.base+'/#settings/personal-slack');
  await page.getByRole('button',{name:'Back to workspace',exact:true}).click();
  await page.getByRole('button',{name:'Private session',exact:true}).waitFor();
  assert.equal(await page.getByRole('button',{name:'Private session',exact:true}).getAttribute('aria-pressed'),'false');
});
for(const theme of ['dark','light'])for(const width of [1440,768,320])test(`Settings pages wrap at ${width}px in ${theme}`,async t=>{
  fixture.reset();const page=await open(t,'memory',width,theme);
  for(const route of ['memory','skills','connections','admin','secrets','automations','users','general','overview','performance','usage']){
    await page.goto(fixture.base+'/#settings/'+route);
    await page.waitForFunction(()=>!document.querySelector('.ns-content')?.textContent.includes('Loading settings…'));
    await page.locator(route==='overview'?'.ns-overview-grid':route==='connections'?'.ns-personal-connections':route==='general'?'.ns-records':['performance','usage'].includes(route)?'#analytics-report-panel[aria-busy="false"]':'.ns-toolbar').first().waitFor();
    assert.equal(await page.locator('.ns-content').evaluate(el=>el.scrollWidth<=el.clientWidth),true,route);
    assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),true,route);
    if(process.env.MOYAI_UI_CAPTURE_DIR){await fs.mkdir(process.env.MOYAI_UI_CAPTURE_DIR,{recursive:true});await page.screenshot({path:path.join(process.env.MOYAI_UI_CAPTURE_DIR,`${route}-${width}-${theme}.png`)});}
  }
});

const mcpSection=page=>page.getByRole('region',{name:'MCP connections',exact:true});
const gatewaySection=page=>page.getByRole('region',{name:'LiteLLM gateways',exact:true});
const connectionWrites=()=>fixture.state.requests.filter(r=>r.path.startsWith('/api/connections')&&['POST','PUT'].includes(r.method)&&!r.path.endsWith('/check'));

for(const kind of ['mcp','litellm'])test(`${kind} attention preserves chat permissions and refreshes pending status`,async t=>{
  fixture.reset();
  const row=(kind==='mcp'?mcpConnection:gatewayConnection)({read_only:false});
  row.policy.use_proactively=false;
  row.attention={eligible:true,reason:null,use_proactively:false,status:'disabled',readable_tools:['lookup']};
  fixture.state.connections=[row];
  const page=await open(t,'admin');
  const section=kind==='mcp'?mcpSection(page):gatewaySection(page);
  await section.getByRole('switch',{name:'Use proactively',exact:true}).click();
  await section.getByText('Saved. Dot is setting up its next check.',{exact:true}).waitFor();
  const write=fixture.state.requests.find(r=>r.path===`/api/connections/${row.id}/attention`&&r.method==='PATCH');
  assert.deepEqual(write.body,{revision:1,use_proactively:true});
  assert.equal(row.read_only,false);
  assert.equal(row.policy.require_approval,true);
  row.attention.status='active';
  await section.getByText('Included in your Dot’s scheduled attention checks.',{exact:true}).waitFor();
  await section.getByRole('switch',{name:'Use proactively',exact:true}).click();
  await section.getByText('Available in chat. Automatic checks are off.',{exact:true}).waitFor();
  assert.equal(row.revision,3);
  assert.equal(fixture.state.requests.filter(r=>r.path.endsWith('/attention')&&r.method==='PATCH').length,2);
});

const organizationAccount=(id,patch={})=>({
  id,connected:false,scope:'organization',enabled:true,read_only:false,oauth_configured:true,
  label:'',identity:'Not connected',tools:[],check_status:null,checked_at:null,app_registered:id==='github',...patch,
});
for(const theme of ['dark','light'])for(const width of [1440,768,320])test(`Personal apps connect without token entry at ${width}px in ${theme}`,async t=>{
  fixture.reset();fixture.state.role='member';
  const page=await open(t,'connections',width,theme);
  const apps=page.getByRole('region',{name:'Your apps',exact:true});
  const connect=apps.getByRole('button',{name:'Connect personal GitHub',exact:true});
  await connect.waitFor();assert.equal(await connect.isEnabled(),true);
  assert.equal(await apps.getByRole('button',{name:'Reconnect personal Slack',exact:true}).isEnabled(),true);
  assert.equal(await apps.locator('input:not([type="checkbox"])').count(),0);
  await connect.focus();assert.equal(await connect.evaluate(el=>el===document.activeElement),true);
  assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),true);
  await page.route('https://provider.example.test/**',route=>route.fulfill({contentType:'text/html',body:'<h1>Fixture provider consent</h1>'}));
  await connect.click();await page.waitForURL('https://provider.example.test/authorize?provider=github');
  assert.equal(fixture.state.requests.filter(r=>r.path==='/api/personal-connections/github/oauth').length,1);
});
test('Your apps reuses the existing Personal Slack authorization',async t=>{
  fixture.reset();
  const page=await open(t,'connections');
  const apps=page.getByRole('region',{name:'Your apps',exact:true});
  await apps.getByRole('button',{name:'Reconnect personal Slack',exact:true}).click();
  await page.waitForURL('**/?fixture-oauth=1#settings/personal-slack');
  assert.equal(fixture.state.requests.filter(r=>r.path==='/api/connections/slack/personal/oauth'&&r.method==='POST').length,1);
  assert.equal(fixture.state.requests.filter(r=>r.path==='/api/personal-connections/slack/oauth').length,0);
  assert.deepEqual(fixture.state.requests.find(r=>r.path===personalPath+'/oauth').body,{use_proactively:false,consent_revision:0},'reconnect preserves an existing opt-out');
});
for(const proactive of [true,false])test(`New personal Slack carries proactive=${proactive} through the existing OAuth flow`,async t=>{
  fixture.reset();Object.assign(fixture.state.personal,{connected:false,health:'absent',connection_id:null});
  Object.assign(fixture.state.personal.attention,{eligible:false,reason:'disconnected'});
  const page=await open(t,'connections');
  const slack=page.getByRole('region',{name:'Your Slack connection',exact:true});
  const toggle=slack.getByRole('switch',{name:'Use proactively',exact:true});
  assert.equal(await toggle.isChecked(),true);
  if(!proactive)await toggle.click();
  await slack.getByRole('button',{name:'Connect personal Slack',exact:true}).click();
  await page.waitForURL('**/?fixture-oauth=1#settings/personal-slack');
  assert.deepEqual(fixture.state.requests.find(r=>r.path===personalPath+'/oauth').body,{use_proactively:proactive,consent_revision:0});
});
test('Personal Slack uses its canonical account for attention and refreshes pending status',async t=>{
  fixture.reset();const page=await open(t,'connections');
  const slack=page.getByRole('region',{name:'Your Slack connection',exact:true});
  await slack.getByRole('switch',{name:'Use proactively',exact:true}).click();
  await slack.getByText('Saved. Dot is setting up its next check.',{exact:true}).waitFor();
  const write=fixture.state.requests.find(r=>r.path==='/api/connections/personal-slack-owner/attention');
  assert.deepEqual(write.body,{revision:1,use_proactively:true,consent_revision:0});
  fixture.state.personal.attention.status='active';
  await slack.getByText('Included in your Dot’s scheduled attention checks.',{exact:true}).waitFor();
  await slack.getByRole('switch',{name:'Use proactively',exact:true}).click();
  await slack.getByText('Available in chat. Automatic checks are off.',{exact:true}).waitFor();
  assert.equal(fixture.state.personal.use_proactively,false);
  assert.equal(fixture.state.personal.attention.consent_revision,2);
  assert.equal(fixture.state.requests.filter(r=>r.path==='/api/connections'&&r.method==='POST').length,0);
});
test('Revoked personal Slack access discards a late attention response',async t=>{
  fixture.reset();
  let release;fixture.state.attentionGate=new Promise(resolve=>{release=resolve;});t.after(()=>release());
  const page=await open(t,'connections');
  const slack=page.getByRole('region',{name:'Your Slack connection',exact:true});
  const request=page.waitForRequest(r=>r.method()==='PATCH'&&r.url().endsWith('/personal-slack-owner/attention'));
  await slack.getByRole('switch',{name:'Use proactively',exact:true}).click();await request;
  fixture.state.personal={...fixture.state.personal,available:false,connected:false,connection_id:null,attention:null,health:'absent'};
  await page.evaluate(()=>window.dispatchEvent(new Event('moyai:access-changed')));
  await slack.getByText('Sign in with your individual work account to connect Slack.',{exact:true}).waitFor();
  release();
  assert.equal(await slack.getByRole('switch',{name:'Use proactively',exact:true}).count(),0);
  assert.equal(await slack.getByText('Saved. Dot is setting up its next check.',{exact:true}).count(),0);
});
for(const provider of ['github','google_calendar','gmail'])test(`${provider} connects with explicit proactive preference and no credential form`,async t=>{
  fixture.reset();const row=fixture.state.personalApps.find(item=>item.provider===provider);
  row.configured=true;
  const page=await open(t,'connections');
  const app=page.getByRole('region',{name:'Your apps',exact:true}).getByRole('article').filter({has:page.getByRole('heading',{name:row.name,exact:true})});
  const proactive=app.getByRole('switch',{name:'Use proactively',exact:true});
  await proactive.waitFor();assert.equal(await proactive.getAttribute('aria-checked'),'true');
  await proactive.click();assert.equal(await proactive.getAttribute('aria-checked'),'false');
  await page.route('https://provider.example.test/**',route=>route.fulfill({contentType:'text/html',body:'<h1>Fixture provider consent</h1>'}));
  await app.getByRole('button',{name:`Connect personal ${row.name}`,exact:true}).click();
  await page.waitForURL(`https://provider.example.test/authorize?provider=${provider}`);
  const request=fixture.state.requests.find(r=>r.path===`/api/personal-connections/${provider}/oauth`);
  assert.deepEqual(request.body,{use_proactively:false});
});
for(const [label,field] of [
  ['Allow meeting creation','calendar_event_writes'],
  ['Allow meeting edits and cancellations','calendar_existing_changes'],
])test(`Calendar grants only the selected meeting permission: ${label}`,async t=>{
  fixture.reset();
  const row=fixture.state.personalApps.find(item=>item.provider==='google_calendar');
  row.configured=true;
  const page=await open(t,'connections');
  const app=page.getByRole('region',{name:'Your apps'}).getByRole('article').filter({has:page.getByRole('heading',{name:row.name,exact:true})});
  const choice=app.getByRole('switch',{name:label,exact:true});
  assert.equal(await choice.getAttribute('aria-checked'),'false');
  await choice.click();
  await page.route('https://provider.example.test/**',route=>route.fulfill({contentType:'text/html',body:'<h1>Fixture provider consent</h1>'}));
  await app.getByRole('button',{name:`Connect personal ${row.name}`,exact:true}).click();
  await page.waitForURL('https://provider.example.test/authorize?provider=google_calendar');
  const request=fixture.state.requests.find(r=>r.path==='/api/personal-connections/google_calendar/oauth');
  assert.deepEqual(request.body,{use_proactively:true,[field]:true});
});
test('Connected Google app toggles attention with revision and displays pending/off states',async t=>{
  fixture.reset();const row=fixture.state.personalApps.find(item=>item.provider==='gmail');
  Object.assign(row,{configured:true,connected:true,connection_id:'gmail-owner',revision:3,attention_status:'active'});
  const page=await open(t,'connections');
  const app=page.getByRole('article').filter({has:page.getByRole('heading',{name:'Gmail',exact:true})});
  await app.getByText('Included in your Dot’s scheduled attention checks.',{exact:true}).waitFor();
  await app.getByRole('switch',{name:'Use proactively',exact:true}).click();
  await app.getByText('Available in chat. Automatic checks are off.',{exact:true}).waitFor();
  assert.deepEqual(fixture.state.requests.find(r=>r.method==='PATCH'&&r.path.endsWith('/attention')).body,{revision:3,use_proactively:false});
  await app.getByRole('switch',{name:'Use proactively',exact:true}).click();
  await app.getByText('Saved. Dot is setting up its next check.',{exact:true}).waitFor();
  assert.equal(row.revision,5);
});
test('Personal account attention becomes active without reloading or claiming readiness early',async t=>{
  fixture.reset();const row=fixture.state.personalApps.find(item=>item.provider==='github');
  Object.assign(row,{configured:true,connected:true,connection_id:'github-owner',revision:3,use_proactively:true,attention_status:'pending'});
  const page=await open(t,'connections');
  await page.goto(fixture.base+'/?personal_connection=success&provider=github#settings/connections');
  const apps=page.getByRole('region',{name:'Your apps',exact:true});
  const app=apps.getByRole('article').filter({has:page.getByRole('heading',{name:'GitHub',exact:true})});
  await app.getByText('Saved. Dot is setting up its next check.',{exact:true}).waitFor();
  await app.getByText('Your account · Changes require your approval',{exact:true}).waitFor();
  assert.match(await apps.getByRole('status').innerText(),/Dot is setting up its next check/);
  assert.doesNotMatch(await apps.getByRole('status').innerText(),/attention is active|ready for your/);
  row.attention_status='active';
  await app.getByText('Included in your Dot’s scheduled attention checks.',{exact:true}).waitFor();
  assert.match(await apps.getByRole('status').innerText(),/Dot attention is active/);
  assert.equal(fixture.state.requests.filter(r=>r.method==='PATCH').length,0,'status refresh must not recreate enrollment');
});
test('Personal app errors retry and disconnect requires confirmation',async t=>{
  fixture.reset();fixture.state.personalAppsError=true;
  const page=await open(t,'connections');
  const apps=page.getByRole('region',{name:'Your apps',exact:true});
  await apps.getByRole('alert').waitFor();fixture.state.personalAppsError=false;
  await apps.getByRole('button',{name:'Retry',exact:true}).click();
  fixture.state.personalAppMutationError=true;
  await apps.getByRole('button',{name:'Connect personal GitHub',exact:true}).click();
  await apps.getByRole('status').filter({hasText:'Could not connect GitHub'}).waitFor();
  fixture.state.personalAppMutationError=false;
  Object.assign(fixture.state.personalApps[0],{connected:true,connection_id:'personal-github'});
  await page.reload();
  await apps.getByRole('button',{name:'Disconnect personal GitHub',exact:true}).click();
  const dialog=page.getByRole('dialog',{name:'Disconnect GitHub?',exact:true});
  await dialog.getByRole('button',{name:'Cancel',exact:true}).click();
  assert.equal(fixture.state.requests.filter(r=>r.method==='DELETE').length,0);
  await apps.getByRole('button',{name:'Disconnect personal GitHub',exact:true}).click();
  await dialog.getByRole('button',{name:'Disconnect account',exact:true}).click();
  await apps.getByRole('button',{name:'Connect personal GitHub',exact:true}).waitFor();
  assert.equal(fixture.state.requests.filter(r=>r.path==='/api/personal-connections/github'&&r.method==='DELETE').length,1);
});
test('Personal authorization responses cannot redirect a different signed-in user',async t=>{
  fixture.reset();
  let release;fixture.state.personalAppMutationGate=new Promise(resolve=>{release=resolve;});t.after(()=>release());
  const page=await open(t,'connections');
  await page.getByRole('button',{name:'Connect personal GitHub',exact:true}).click();
  await page.getByRole('button',{name:'Connect personal GitHub',exact:true}).filter({hasText:'Connecting'}).waitFor();
  await page.evaluate(()=>window.dispatchEvent(new Event('moyai:access-changed')));
  release();
  await page.getByRole('button',{name:'Connect personal GitHub',exact:true}).filter({hasText:/^Connect/}).waitFor();
  assert.ok(page.url().startsWith(fixture.base));
});
test('Shared identities cannot initiate personal app authorization',async t=>{
  fixture.reset();fixture.state.individual=false;fixture.state.connections=[gatewayConnection()];
  const page=await open(t,'connections');
  const apps=page.getByRole('region',{name:'Your apps',exact:true});
  await apps.getByText('Sign in with your individual work account to connect your apps.',{exact:true}).waitFor();
  assert.equal(await apps.getByRole('button').count(),0);
  assert.equal(fixture.state.requests.filter(r=>r.path==='/api/personal-connections').length,0);
  await page.waitForLoadState('networkidle');assert.equal(await page.getByRole('region',{name:'MCP servers',exact:true}).count(),0);
});
for(const [id,name] of [['slack','Slack'],['github','GitHub']])test(`${name} Connect opens authorization directly without token entry`,async t=>{
  fixture.reset();fixture.state.organizationConnections=[organizationAccount(id)];
  const page=await open(t,'admin');
  await page.getByRole('button',{name:`Connect ${name}`,exact:true}).click();
  await page.waitForURL(`**/?fixture-provider=${id}#settings/admin`);
  assert.equal(fixture.state.requests.filter(r=>r.path===`/api/connections/${id}/oauth`&&r.method==='POST').length,1);
  assert.equal(await page.getByRole('dialog').count(),0);
});
test('Missing Slack app configuration explains setup and keeps manual tokens optional',async t=>{
  fixture.reset();fixture.state.organizationConnections=[organizationAccount('slack',{oauth_configured:false})];
  const page=await open(t,'admin',320);
  await page.getByRole('button',{name:'Connect Slack',exact:true}).click();
  const dialog=page.getByRole('dialog',{name:'Slack · Connect account'});
  await dialog.getByRole('heading',{name:'Set up Slack for this workspace'}).waitFor();
  assert.equal(await dialog.getByRole('textbox',{name:'Access token',exact:true}).isVisible(),false);
  assert.match(await dialog.innerText(),/A user access token alone does not enable replies/);
  assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),true);
  assert.equal(fixture.state.requests.filter(r=>r.path.endsWith('/oauth')).length,0);
  await dialog.getByText('Advanced: connect with an access token',{exact:true}).click();
  await dialog.getByRole('textbox',{name:'Access token',exact:true}).waitFor();
});
test('New GitHub connection starts manifest registration with just the organization',async t=>{
  fixture.reset();fixture.state.organizationConnections=[organizationAccount('github',{app_registered:false})];
  const page=await open(t,'admin');
  await page.getByRole('button',{name:'Connect GitHub',exact:true}).click();
  const dialog=page.getByRole('dialog',{name:'GitHub · Connect account'});
  assert.equal(await dialog.getByLabel('PEM private key',{exact:true}).isVisible(),false);
  await dialog.getByRole('textbox',{name:'GitHub organization',exact:true}).fill('example-org');
  await dialog.getByRole('button',{name:'Continue with GitHub',exact:true}).click();
  await page.waitForURL('**/?fixture-provider=github#settings/admin');
  assert.deepEqual(fixture.state.requests.find(r=>r.path==='/api/connections/github/oauth').body,{organization:'example-org'});
});
test('Organization authorization failure stays on the list and can be retried',async t=>{
  fixture.reset();fixture.state.organizationConnections=[organizationAccount('slack')];
  fixture.state.organizationOAuthError='The app configuration changed. Refresh and try again.';
  const page=await open(t,'admin');
  await page.getByRole('button',{name:'Connect Slack',exact:true}).click();
  await page.getByRole('alert').filter({hasText:'The app configuration changed'}).waitFor();
  fixture.state.organizationOAuthError=null;
  await page.getByRole('button',{name:'Connect Slack',exact:true}).click();
  await page.waitForURL('**/?fixture-provider=slack#settings/admin');
});
test('Workspace connections are on Admin settings, which members cannot open',async t=>{
  fixture.reset();fixture.state.role='member';
  const page=await open(t,'admin');
  await page.getByRole('heading',{name:'Administrator access required',exact:true}).waitFor();
  await page.goto(fixture.base+'/#settings/connections');
  await page.getByRole('region',{name:'Your apps',exact:true}).waitFor();
  for(const name of ['Organization connections','LiteLLM gateways','MCP connections'])assert.equal(await page.getByRole('region',{name,exact:true}).count(),0);
  assert.equal(fixture.state.requests.filter(r=>r.path==='/api/product/connections').length,0);
});

const serverChecks=()=>fixture.state.requests.filter(r=>/^\/api\/connections\/[^/]+\/check$/.test(r.path)).map(r=>r.path);
test('A member sees the MCP servers of their gateway on Connections, read only',async t=>{
  fixture.reset();fixture.state.role='member';
  const login=gatewayConnection({name:'LiteLLM Gateway'});login.policy.gateway_login=true;delete login.policy.gateway_discovery;
  fixture.state.connections=[login,gatewayConnection({id:'disabled-gateway',enabled:false}),mcpConnection({id:'own-mcp'})];
  fixture.state.connectionCheck={tool_count:4,tools:[
    {name:'list_issues',description:'Find issues.',server:'Linear'},{name:'search',description:null,server:'Notion'},
    {name:'save_issue_with_a_long_tool_name_that_has_to_wrap_on_a_narrow_phone_screen',description:null,server:'Linear'},{name:'lookup',description:null,server:null}]};
  fixture.state.connectionsError=true;fixture.state.connectionCheckError='The gateway did not answer.';
  const page=await open(t,'connections',390);
  const section=page.getByRole('region',{name:'MCP servers',exact:true}),retry=page.getByRole('button',{name:'Retry',exact:true});
  await page.getByRole('alert').filter({hasText:'Your MCP servers could not be loaded.'}).waitFor();
  await page.getByRole('region',{name:'Your apps',exact:true}).getByRole('heading',{name:'GitHub',exact:true}).waitFor();
  fixture.state.connectionsError=false;await retry.click();
  assert.match(await section.getByRole('alert').innerText(),/MCP servers from LiteLLM Gateway could not be loaded/);
  fixture.state.connectionCheckError='';await retry.click();
  await section.locator('.ns-record').first().waitFor();
  assert.deepEqual(await section.locator('.ns-record h3').allInnerTexts(),['Linear','Notion','LiteLLM Gateway']);
  assert.equal(await section.getByRole('button').count(),0);
  const linear=section.locator('.ns-record').first();
  assert.equal(await linear.locator('summary').textContent(),'2 tools from Linear');
  await linear.locator('summary').click();await linear.getByText('Find issues.',{exact:true}).waitFor();
  assert.deepEqual(await linear.locator('code').allInnerTexts(),fixture.state.connectionCheck.tools.filter(tool=>tool.server==='Linear').map(tool=>tool.name));
  assert.equal(await page.locator('.ns-content').evaluate(el=>el.scrollWidth<=el.clientWidth),true);
  assert.deepEqual(serverChecks(),Array(2).fill(`/api/connections/${login.id}/check`));
});
test('Where people sign in through the gateway, Admin settings sets up no gateway or MCP connection and an administrator reads its MCP servers on Connections',async t=>{
  fixture.reset();
  const login=gatewayConnection({name:'LiteLLM Gateway'});login.policy.gateway_login=true;delete login.policy.gateway_discovery;
  fixture.state.connections=[login,mcpConnection({id:'own-mcp'})];
  fixture.state.connectionCheck={tool_count:1,tools:[{name:'list_issues',description:'Find issues.',server:'Linear'}]};
  const page=await open(t,'admin'),servers=page.getByRole('region',{name:'MCP connections',exact:true});
  // Without gateway sign-in a gateway is connected here by key, and its row is also among the MCP connections.
  await page.getByRole('region',{name:'LiteLLM gateways',exact:true}).getByRole('button',{name:'Connect LiteLLM Gateway',exact:true}).waitFor();
  assert.deepEqual(await servers.locator('.ns-record h2').allInnerTexts(),['LiteLLM Gateway','Research gateway']);

  await servers.getByRole('button',{name:'Add MCP connection',exact:true}).waitFor();
  fixture.state.gatewaySignIn=true;
  await Promise.all([page.waitForResponse(response=>response.url().endsWith('/api/auth/config')),page.reload()]);
  await page.getByRole('region',{name:'Organization connections',exact:true}).waitFor();
  await page.waitForFunction(()=>!document.querySelector('.ns-content [role=status]'));
  assert.equal(await page.getByRole('region',{name:/LiteLLM gateways|MCP connections/}).count(),0);
  assert.equal(await page.getByText(/Connect LiteLLM Gateway|Add MCP connection|Research gateway/).count(),0);

  await page.goto(fixture.base+'/#settings/connections');
  const given=page.getByRole('region',{name:'MCP servers',exact:true});
  await given.locator('.ns-record').first().waitFor();
  assert.deepEqual(await given.locator('.ns-record h3').allInnerTexts(),['Linear']);
  assert.equal(await given.getByRole('button').count(),0);
});
test('Connections lists no MCP servers without an enabled gateway that serves them',async t=>{
  fixture.reset();fixture.state.role='member';
  const skillsOnly=gatewayConnection({id:'skills-only'});skillsOnly.policy.gateway.mcp=false;
  fixture.state.connections=[gatewayConnection({enabled:false}),skillsOnly,mcpConnection({id:'own-mcp'})];
  const page=await open(t,'connections');await page.waitForLoadState('networkidle');
  assert.equal(await page.getByRole('region',{name:'MCP servers',exact:true}).count(),0);
  assert.deepEqual(serverChecks(),[]);
});

test('LiteLLM creation waits for defaults and sends a personal key through the generated API',async t=>{
  fixture.reset();
  let release;fixture.state.gatewayDefaultsGate=new Promise(resolve=>{release=resolve;});t.after(()=>release());
  const page=await open(t,'admin');
  const add=page.getByRole('button',{name:'Connect LiteLLM Gateway',exact:true});
  await add.waitFor();assert.equal(await add.isEnabled(),false);
  release();await add.click();
  const dialog=page.getByRole('dialog');
  assert.equal(await dialog.getByLabel('Gateway URL',{exact:true}).inputValue(),fixture.state.gatewayDefaults.url);
  const key=dialog.getByLabel('Personal LiteLLM key',{exact:true});
  assert.equal(await key.inputValue(),'');assert.equal(await key.getAttribute('type'),'password');
  assert.notEqual(await key.getAttribute('required'),null);
  assert.match(await dialog.innerText(),/belongs to you.*authorized/i);
  assert.match(await dialog.innerText(),/does not inherit.*inference key/i);
  for(const label of ['Read only','Connect Skills Hub','Connect MCP Gateway'])assert.equal(await dialog.getByLabel(label,{exact:true}).isChecked(),true);
  assert.equal(await dialog.getByLabel('Share with workspace members',{exact:true}).count(),0);
  assert.equal(await dialog.getByLabel('Clear saved token',{exact:true}).count(),0);
  await dialog.getByLabel('Account name',{exact:true}).fill('My personal gateway');
  await key.fill('synthetic-personal-key');
  await dialog.getByRole('button',{name:'Save',exact:true}).click();await dialog.waitFor({state:'hidden'});
  await page.getByRole('heading',{name:'My personal gateway',exact:true}).waitFor();
  assert.deepEqual(connectionWrites().map(({method,body})=>({method,body})),[{method:'POST',body:{
    name:'My personal gateway',kind:'litellm',credential:'synthetic-personal-key',shared:false,read_only:true,enabled:true,
    policy:{require_approval:true,use_proactively:true,mcp:null,gateway:{url:fixture.state.gatewayDefaults.url,skills:true,mcp:true}},
  }}]);
  assert.doesNotMatch(await page.locator('.ns-content').innerText(),/synthetic-personal-key/);
});

test('LiteLLM edits preserve the key and policy, require replacement for URL changes and disable without clearing',async t=>{
  fixture.reset();const original=gatewayConnection({read_only:false});
  original.policy.require_approval=false;original.policy.allowed_tools=['lookup'];fixture.state.connections=[original];
  const policy=structuredClone(original.policy),page=await open(t,'admin'),section=gatewaySection(page);
  await section.getByRole('button',{name:'Edit Personal LiteLLM',exact:true}).click();
  let dialog=page.getByRole('dialog');
  assert.match(await dialog.innerText(),/Leave blank.*saved key.*replacement.*URL/i);
  assert.equal(await dialog.getByLabel('Replacement personal key',{exact:true}).inputValue(),'');
  await dialog.getByLabel('Account name',{exact:true}).fill('Renamed LiteLLM');
  await dialog.getByRole('button',{name:'Save',exact:true}).click();await dialog.waitFor({state:'hidden'});
  assert.deepEqual(connectionWrites()[0].body,{name:'Renamed LiteLLM',kind:'litellm',credential:'',shared:false,read_only:false,enabled:true,policy});
  await section.getByRole('button',{name:'Edit Renamed LiteLLM',exact:true}).click();dialog=page.getByRole('dialog');
  await dialog.getByLabel('Gateway URL',{exact:true}).fill('https://replacement.example.com/v1');
  await dialog.getByRole('button',{name:'Save',exact:true}).click();
  await dialog.getByRole('alert').filter({hasText:'requires a replacement key'}).waitFor();
  assert.equal(connectionWrites().length,1);
  await dialog.getByLabel('Replacement personal key',{exact:true}).fill('replacement-personal-key');
  await dialog.getByLabel('Connect MCP Gateway',{exact:true}).uncheck();
  await dialog.getByRole('button',{name:'Save',exact:true}).click();await dialog.waitFor({state:'hidden'});
  assert.deepEqual(connectionWrites()[1].body,{...connectionWrites()[0].body,credential:'replacement-personal-key',
    policy:{...policy,gateway:{url:'https://replacement.example.com/v1',skills:true,mcp:false}}});
  await section.getByRole('button',{name:'Disable Renamed LiteLLM',exact:true}).click();
  await page.getByRole('dialog').getByRole('button',{name:'Disable connection',exact:true}).click();
  await page.getByRole('dialog').waitFor({state:'hidden'});
  assert.deepEqual(connectionWrites()[2].body,{...connectionWrites()[1].body,credential:'',enabled:false});
  await section.getByText('LiteLLM Gateway · Disabled',{exact:true}).waitFor();
  assert.equal(await section.getByRole('button',{name:/Refresh capabilities/}).count(),0);
});

test('LiteLLM capability refresh preserves an unrelated MCP editor draft and focus',async t=>{
  fixture.reset();fixture.state.connections=[gatewayConnection(),mcpConnection({id:'second-connection'})];
  let release;fixture.state.connectionSaveGate=new Promise(resolve=>{release=resolve;});t.after(()=>release());
  const page=await open(t,'admin'),section=gatewaySection(page);
  const request=page.waitForRequest(r=>r.method()==='PUT'&&r.url().endsWith('/api/connections/'+fixture.state.connections[0].id));
  await section.getByRole('button',{name:'Refresh capabilities Personal LiteLLM',exact:true}).click();await request;
  await mcpSection(page).getByRole('button',{name:'Edit Research gateway',exact:true}).click();
  const dialog=page.getByRole('dialog'),name=dialog.getByLabel('Account name',{exact:true});
  await name.fill('Keep my unsaved MCP draft');
  release();
  // The retained modal correctly hides the background from accessibility queries.
  await page.locator('section[aria-label="LiteLLM gateways"] button').filter({hasText:'Refresh capabilities'}).waitFor();
  assert.equal(await dialog.isVisible(),true,'Discovery must not invalidate unrelated editors');
  assert.equal(await name.inputValue(),'Keep my unsaved MCP draft');
  assert.equal(await name.evaluate(el=>el===document.activeElement),true);
  assert.equal(connectionWrites().length,1);
  assert.equal(connectionWrites()[0].body.credential,'');
  await dialog.getByRole('button',{name:'Cancel',exact:true}).click();
});

for(const theme of ['dark','light'])for(const width of [1440,768,320])test(`LiteLLM discovery guidance and editor fit ${width}px in ${theme}`,async t=>{
  fixture.reset();const row=gatewayConnection({name:'Personal LiteLLM gateway with a long workspace identifier'});
  row.policy.gateway.url='https://gateway.example.com/a-very-long-workspace-specific-endpoint-that-must-wrap-without-overflow';
  row.policy.gateway_discovery.skills={status:'unauthorized',count:0,message:'Bearer NEVER_RENDER_THIS'};
  row.policy.gateway_discovery.mcp={status:'unavailable',count:0,message:'https://private.example.test/?token=secret'};
  fixture.state.connections=[row];
  const page=await open(t,'admin',width,theme),section=gatewaySection(page);
  await section.locator('dd').filter({hasText:'Key needs access'}).waitFor();
  assert.match(await section.innerText(),/grant your personal key access/);
  assert.match(await section.innerText(),/Check the gateway URL/);
  assert.doesNotMatch(await section.innerText(),/NEVER_RENDER_THIS|private\.example\.test/);
  await section.locator('article').scrollIntoViewIfNeeded();
  assert.equal(await page.locator('.ns-content').evaluate(el=>el.scrollWidth<=el.clientWidth),true);
  assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),true);
  if(process.env.MOYAI_UI_CAPTURE_DIR){await fs.mkdir(process.env.MOYAI_UI_CAPTURE_DIR,{recursive:true});await page.screenshot({path:path.join(process.env.MOYAI_UI_CAPTURE_DIR,`litellm-list-${width}-${theme}.png`)});}
  await section.getByRole('button',{name:/^Edit /}).click();
  const dialog=page.getByRole('dialog');await dialog.waitFor();
  assert.equal(await dialog.evaluate(el=>el.scrollWidth<=el.clientWidth),true);
  await dialog.getByLabel('Replacement personal key',{exact:true}).focus();await page.keyboard.press('Tab');
  assert.equal(await dialog.getByLabel('Read only',{exact:true}).evaluate(el=>el===document.activeElement),true);
  if(process.env.MOYAI_UI_CAPTURE_DIR)await page.screenshot({path:path.join(process.env.MOYAI_UI_CAPTURE_DIR,`litellm-editor-${width}-${theme}.png`)});
  await dialog.getByRole('button',{name:'Save',exact:true}).scrollIntoViewIfNeeded();
  const saveBounds=await dialog.getByRole('button',{name:'Save',exact:true}).boundingBox();
  assert.ok(saveBounds.y>=0&&saveBounds.y+saveBounds.height<=page.viewportSize().height);
  await page.keyboard.press('Escape');await dialog.waitFor({state:'hidden'});
  fixture.state.gatewayDiscovery={skills:{status:'error',count:0,message:'NEVER_RENDER_THIS'},mcp:{status:'disabled',count:0,message:''},skill_catalog:[]};
  await section.getByRole('button',{name:/^Refresh capabilities/}).click();
  await section.getByText('Discovery failed. Try Refresh capabilities again.',{exact:true}).waitFor();
  await section.getByText('Disabled',{exact:true}).waitFor();
  fixture.state.gatewayDiscovery=gatewayConnection().policy.gateway_discovery;
  await section.getByRole('button',{name:/^Refresh capabilities/}).click();
  await section.getByText('2 available',{exact:true}).waitFor();await section.getByText('3 available',{exact:true}).waitFor();
  assert.doesNotMatch(await section.innerText(),/grant your personal key access|Discovery failed|NEVER_RENDER_THIS/);
});

test('Hosted connections retain organization integrations and expose only custom MCP rows',async t=>{
  fixture.reset();
  fixture.state.connections=[mcpConnection(),mcpConnection({id:'shared',name:'Workspace gateway',shared:true,owner_id:'another-admin'}),mcpConnection({id:'legacy-slack',kind:'slack',name:'Canonical Slack'})];
  const page=await open(t,'admin');
  const section=mcpSection(page);
  await section.getByRole('heading',{name:'Research gateway'}).waitFor();
  assert.equal(await section.getByRole('heading',{name:'Canonical Slack'}).count(),0);
  const shared=section.locator('article').filter({hasText:'Workspace gateway'});
  assert.equal(await shared.getByRole('button',{name:/Edit|Disable/}).count(),0);
  await shared.getByRole('button',{name:/Check connection/}).waitFor();
  await section.getByRole('searchbox').fill('no match');
  await section.getByRole('heading',{name:'No matching MCP connections'}).waitFor();
  await section.getByRole('button',{name:'Clear filters',exact:true}).click();
  await section.getByRole('heading',{name:'Workspace gateway'}).waitFor();
  await section.getByRole('button',{name:'Add MCP connection',exact:true}).click();
  const dialog=page.getByRole('dialog',{name:'Add MCP connection',exact:true});
  assert.equal(await dialog.getByRole('combobox',{name:'Service',exact:true}).count(),0);
  assert.equal(await dialog.getByLabel('Bearer token (optional)',{exact:true}).getAttribute('required'),null);
  assert.equal(await dialog.getByLabel('Server URL',{exact:true}).getAttribute('type'),'url');
  assert.match(await dialog.innerText(),/https:\/\/gateway\.example\.com\/mcp/);
  await page.keyboard.press('Escape');await dialog.waitFor({state:'hidden'});
  await page.waitForFunction(()=>document.activeElement?.textContent==='Add MCP connection');
});

for(const bearer of ['', 'synthetic-bearer'])test(`Hosted MCP creation supports ${bearer?'bearer':'no'} authentication and preserves default policy`,async t=>{
  fixture.reset();const page=await open(t,'admin');
  await mcpSection(page).getByRole('button',{name:'Add MCP connection',exact:true}).click();
  const dialog=page.getByRole('dialog',{name:'Add MCP connection',exact:true});
  await dialog.getByLabel('Account name',{exact:true}).fill('My MCP gateway');
  await dialog.getByLabel('Server URL',{exact:true}).fill('https://gateway.example.com/mcp');
  if(bearer)await dialog.getByLabel('Bearer token (optional)',{exact:true}).fill(bearer);
  await dialog.getByRole('button',{name:'Save',exact:true}).click();
  await dialog.waitFor({state:'hidden'});
  await mcpSection(page).getByRole('heading',{name:'My MCP gateway',exact:true}).waitFor();
  const [write]=connectionWrites();
  assert.equal(connectionWrites().length,1);assert.equal(write.method,'POST');
  assert.deepEqual(write.body,{name:'My MCP gateway',kind:'mcp',credential:bearer,clear_credential:false,shared:false,read_only:true,enabled:true,policy:{require_approval:true,use_proactively:true,mcp:{url:'https://gateway.example.com/mcp',transport:'streamable_http'}}});
  if(bearer)assert.doesNotMatch(await page.locator('.ns-content').innerText(),/synthetic-bearer/);
});

test('MCP edits preserve policies and blank tokens, and URL changes require rotation or explicit clear',async t=>{
  fixture.reset();const original=mcpConnection({shared:true,read_only:false});
  original.policy.require_approval=false;fixture.state.connections=[original];
  const page=await open(t,'admin'),section=mcpSection(page);
  await section.getByRole('button',{name:'Edit Research gateway',exact:true}).click();
  let dialog=page.getByRole('dialog',{name:'Edit connection',exact:true});
  assert.equal(await dialog.getByLabel('Replacement bearer token',{exact:true}).inputValue(),'');
  assert.equal(await dialog.getByLabel('Clear saved token',{exact:true}).isChecked(),false);
  await dialog.getByLabel('Account name',{exact:true}).fill('Renamed gateway');
  await dialog.getByRole('button',{name:'Save',exact:true}).click();await dialog.waitFor({state:'hidden'});
  let writes=connectionWrites();assert.equal(writes.length,1);assert.equal(writes[0].body.credential,'');
  assert.equal(writes[0].body.clear_credential,false);assert.deepEqual(writes[0].body.policy,original.policy);
  assert.equal(writes[0].body.shared,true);assert.equal(writes[0].body.read_only,false);

  await section.getByRole('button',{name:'Edit Renamed gateway',exact:true}).click();
  dialog=page.getByRole('dialog',{name:'Edit connection',exact:true});
  await dialog.getByLabel('Server URL',{exact:true}).fill('https://replacement.example.com/mcp');
  await dialog.getByRole('button',{name:'Save',exact:true}).click();
  await dialog.getByRole('alert').filter({hasText:'requires a replacement bearer token'}).waitFor();
  assert.equal(connectionWrites().length,1);
  await dialog.getByLabel('Replacement bearer token',{exact:true}).fill('replacement-synthetic-token');
  assert.equal(await dialog.getByLabel('Clear saved token',{exact:true}).isEnabled(),false);
  await dialog.getByRole('button',{name:'Save',exact:true}).click();await dialog.waitFor({state:'hidden'});
  writes=connectionWrites();assert.equal(writes.length,2);assert.equal(writes[1].body.credential,'replacement-synthetic-token');
  assert.equal(writes[1].body.policy.mcp.url,'https://replacement.example.com/mcp');
  assert.deepEqual(writes[1].body.policy.allowed_tools,['lookup']);assert.equal(writes[1].body.policy.require_approval,false);

  await section.getByRole('button',{name:'Edit Renamed gateway',exact:true}).click();
  dialog=page.getByRole('dialog',{name:'Edit connection',exact:true});
  await dialog.getByLabel('Server URL',{exact:true}).fill('https://public.example.com/mcp');
  await dialog.getByLabel('Clear saved token',{exact:true}).check();
  assert.equal(await dialog.getByLabel('Replacement bearer token',{exact:true}).isEnabled(),false);
  await dialog.getByRole('button',{name:'Save',exact:true}).click();await dialog.waitFor({state:'hidden'});
  writes=connectionWrites();assert.equal(writes.length,3);assert.equal(writes[2].body.credential,'');assert.equal(writes[2].body.clear_credential,true);
  assert.equal(writes[2].body.policy.mcp.url,'https://public.example.com/mcp');
});

test('MCP save failures keep the draft, and disabling preserves policy and credential',async t=>{
  fixture.reset();fixture.state.connections=[mcpConnection()];const page=await open(t,'admin'),section=mcpSection(page);
  await section.getByRole('button',{name:'Edit Research gateway',exact:true}).click();
  const editor=page.getByRole('dialog',{name:'Edit connection',exact:true});
  await editor.getByLabel('Account name',{exact:true}).fill('Preserved draft');
  fixture.state.connectionSaveError='The endpoint is not permitted.';
  await editor.getByRole('button',{name:'Save',exact:true}).click();
  await editor.getByRole('alert').filter({hasText:'The endpoint is not permitted.'}).waitFor();
  assert.equal(await editor.getByLabel('Account name',{exact:true}).inputValue(),'Preserved draft');
  fixture.state.connectionSaveError=null;
  await editor.getByRole('button',{name:'Cancel',exact:true}).click();
  await section.getByRole('button',{name:'Disable Research gateway',exact:true}).click();
  const confirm=page.getByRole('dialog',{name:'Disable Research gateway?',exact:true});
  await confirm.getByRole('button',{name:'Disable connection',exact:true}).click();await confirm.waitFor({state:'hidden'});
  await section.getByText('MCP server / gateway · Disabled',{exact:true}).waitFor();
  const disabled=connectionWrites().at(-1).body;
  assert.equal(disabled.enabled,false);assert.equal(disabled.credential,'');assert.equal(disabled.clear_credential,false);
  assert.deepEqual(disabled.policy,fixture.state.connections[0].policy);
  assert.equal(await section.getByRole('button',{name:/Check connection/}).count(),0);
});

test('MCP tool preview sanitizes failures, retries, escapes descriptions and distinguishes an empty catalog',async t=>{
  fixture.reset();fixture.state.connections=[mcpConnection()];
  fixture.state.connectionCheckError='Authorization: Bearer NEVER_RENDER_THIS https://private.example.test/?token=secret';
  const page=await open(t,'admin');
  await mcpSection(page).getByRole('button',{name:'Check connection Research gateway',exact:true}).click();
  const dialog=page.getByRole('dialog',{name:'Check Research gateway',exact:true});
  await dialog.getByRole('alert').filter({hasText:'Verify the server URL and bearer token'}).waitFor();
  assert.doesNotMatch(await dialog.innerText(),/NEVER_RENDER_THIS|private\.example\.test|token=secret/);
  fixture.state.connectionCheckError=null;
  fixture.state.connectionCheck={tool_count:2,tools:[{name:'lookup',description:'<img src=x onerror=bad()>'},{name:'read_status',description:null}]};
  await dialog.getByRole('button',{name:'Try again',exact:true}).click();
  await dialog.getByRole('status').filter({hasText:'2 tools available'}).waitFor();
  await dialog.getByText('<img src=x onerror=bad()>',{exact:true}).waitFor();
  assert.equal(await dialog.locator('img').count(),0);assert.equal(await dialog.getByRole('listitem').count(),2);
  fixture.state.connectionCheck={tool_count:0,tools:[]};
  await dialog.getByRole('button',{name:'Check again',exact:true}).click();
  await dialog.getByText('0 tools available',{exact:true}).waitFor();
  await dialog.getByText('No tools are available under this connection’s policy.',{exact:false}).waitFor();
  assert.equal(connectionWrites().length,0);
  await page.keyboard.press('Escape');await dialog.waitFor({state:'hidden'});
  await page.waitForFunction(()=>document.activeElement?.textContent.includes('Check connection'));
});

test('A late MCP check cannot replace a new connection preview or a different settings page',async t=>{
  fixture.reset();fixture.state.connections=[mcpConnection(),mcpConnection({id:'22345678-1234-1234-1234-123456789abc',name:'Second gateway'})];
  let release;fixture.state.connectionCheckGate=new Promise(resolve=>{release=resolve;});t.after(()=>release());
  const page=await open(t,'admin'),section=mcpSection(page);
  await section.getByRole('button',{name:'Check connection Research gateway',exact:true}).click();
  await page.getByRole('dialog').getByText('Checking connection…',{exact:true}).waitFor();
  await page.getByRole('dialog').getByRole('button',{name:'Close',exact:true}).first().click();
  fixture.state.connectionCheckGate=null;
  await section.getByRole('button',{name:'Check connection Second gateway',exact:true}).click();
  await page.getByRole('dialog',{name:'Check Second gateway',exact:true}).getByText('1 tool available',{exact:true}).waitFor();
  await page.goto(fixture.base+'/#settings/general');
  await page.locator('.ns-content h1').filter({hasText:'General'}).waitFor();
  release();
  assert.equal(await page.getByRole('dialog').count(),0);
});

test('Revoked MCP access clears an open preview even when the actor and role stay the same',async t=>{
  fixture.reset();fixture.state.connections=[mcpConnection({shared:true,owner_id:'another-admin'})];
  const page=await open(t,'admin'),section=mcpSection(page);
  await section.getByRole('button',{name:'Check connection Research gateway',exact:true}).click();
  await page.getByRole('dialog').getByText('1 tool available',{exact:true}).waitFor();
  fixture.state.connections=[];
  await page.evaluate(()=>window.dispatchEvent(new Event('moyai:access-changed')));
  await page.getByRole('dialog').waitFor({state:'hidden'});
  await section.getByRole('heading',{name:'No MCP connections yet',exact:true}).waitFor();
  assert.equal(await section.getByRole('heading',{name:'Research gateway',exact:true}).count(),0);
});

test('Connection role and individual prop changes clear drafts, previews and confirmations without an access event',async t=>{
  fixture.reset();fixture.state.connections=[mcpConnection()];
  const page=await browser.newPage({viewport:{width:1440,height:1000}});t.after(()=>page.close());
  const errors=[];page.on('pageerror',error=>errors.push(error.message));t.after(()=>assert.deepEqual(errors,[]));
  await page.goto(fixture.base+'/settings-props.html');
  const section=mcpSection(page);
  const updateUser=patch=>page.evaluate(patch=>window.renderSettingsUser({id:'viewer',name:'Alex Example',role:'admin',individual:true,...patch}),patch);
  await section.getByRole('button',{name:'Edit Research gateway',exact:true}).click();
  await page.getByRole('dialog').getByLabel('Replacement bearer token',{exact:true}).fill('transient-synthetic-token');
  let reads=fixture.state.requests.filter(r=>r.path==='/api/connections').length;
  await updateUser({role:'member'});
  await page.getByRole('dialog').waitFor({state:'hidden'});
  await page.getByRole('heading',{name:'Administrator access required',exact:true}).waitFor();
  await updateUser({});
  await section.getByRole('button',{name:'Edit Research gateway',exact:true}).waitFor();
  assert.ok(fixture.state.requests.filter(r=>r.path==='/api/connections').length>reads);
  await section.getByRole('button',{name:'Edit Research gateway',exact:true}).click();
  assert.equal(await page.getByRole('dialog').getByLabel('Replacement bearer token',{exact:true}).inputValue(),'');
  await page.getByRole('dialog').getByRole('button',{name:'Cancel',exact:true}).click();
  await section.getByRole('button',{name:'Check connection Research gateway',exact:true}).click();
  await page.getByRole('dialog').getByText('1 tool available',{exact:true}).waitFor();
  await updateUser({individual:false});
  await page.getByRole('dialog').waitFor({state:'hidden'});
  await section.getByText('Sign in with your individual work account to add or edit connections.',{exact:true}).waitFor();
  await updateUser({});
  await section.getByRole('button',{name:'Disable Research gateway',exact:true}).click();
  await page.getByRole('dialog',{name:'Disable Research gateway?',exact:true}).waitFor();
  fixture.state.connections=[mcpConnection({owner_id:'next-viewer'})];
  reads=fixture.state.requests.filter(r=>r.path==='/api/connections').length;
  await updateUser({id:'next-viewer'});
  await page.getByRole('dialog').waitFor({state:'hidden'});
  await section.getByRole('button',{name:'Edit Research gateway',exact:true}).waitFor();
  assert.ok(fixture.state.requests.filter(r=>r.path==='/api/connections').length>reads);
  assert.equal(connectionWrites().length,0);
});

test('MCP ownership, admin publication and individual sign-in govern editing controls',async t=>{
  fixture.reset();fixture.state.connections=[mcpConnection(),mcpConnection({id:'shared',name:'Admin gateway',shared:true}),mcpConnection({id:'other',name:'Other owner gateway',owner_id:'another-admin',shared:true})];
  const page=await open(t,'admin'),section=mcpSection(page);
  await section.getByRole('button',{name:'Edit Research gateway',exact:true}).waitFor();
  assert.equal(await section.getByRole('button',{name:'Edit Other owner gateway',exact:true}).count(),0);
  await section.getByRole('button',{name:'Add MCP connection',exact:true}).click();
  const dialog=page.getByRole('dialog',{name:'Add MCP connection',exact:true});
  await dialog.getByLabel('Share with workspace members',{exact:true}).waitFor();
  await dialog.getByRole('button',{name:'Cancel',exact:true}).click();
  await section.getByRole('button',{name:'Edit Admin gateway',exact:true}).click();
  await page.getByRole('dialog',{name:'Edit connection',exact:true}).waitFor();
  fixture.state.role='member';await page.evaluate(()=>window.dispatchEvent(new Event('moyai:access-changed')));
  await page.getByRole('dialog').waitFor({state:'hidden'});
  await page.getByRole('heading',{name:'Administrator access required',exact:true}).waitFor();
  fixture.state.role='admin';fixture.state.individual=false;await page.reload();
  await section.getByText('Sign in with your individual work account to add or edit connections.',{exact:true}).waitFor();
  assert.equal(await section.getByRole('button',{name:'Add MCP connection',exact:true}).isEnabled(),false);
  assert.equal(await section.getByRole('button',{name:/Edit |Check connection|Disable /}).count(),0);
});

for(const theme of ['dark','light'])for(const width of [1440,768,320])test(`MCP list, editor and tool preview fit ${width}px in ${theme}`,async t=>{
  fixture.reset();fixture.state.connections=[mcpConnection({name:'Research gateway with a long workspace identifier',policy:{...mcpConnection().policy,mcp:{url:'https://gateway.example.com/a-very-long-workspace-specific-endpoint-that-must-wrap-without-overflow/mcp',transport:'streamable_http'}}})];
  fixture.state.connectionCheck={tool_count:1,tools:[{name:'lookup_with_a_very_long_identifier_that_must_wrap_without_overflow',description:'Synthetic tool preview for responsive UI verification.'}]};
  const page=await open(t,'admin',width,theme),section=mcpSection(page);
  await section.getByRole('heading',{name:'Research gateway with a long workspace identifier',exact:true}).waitFor();
  const check=async(label,locator)=>{
    assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),true,label);
    assert.equal(await locator.evaluate(el=>el.scrollWidth<=el.clientWidth),true,label);
    if(process.env.MOYAI_UI_CAPTURE_DIR){await fs.mkdir(process.env.MOYAI_UI_CAPTURE_DIR,{recursive:true});await page.screenshot({path:path.join(process.env.MOYAI_UI_CAPTURE_DIR,`mcp-${label}-${width}-${theme}.png`)});}
  };
  await section.locator('article').scrollIntoViewIfNeeded();
  await check('list',page.locator('.ns-content'));
  await section.getByRole('button',{name:/^Edit /}).click();
  const editor=page.getByRole('dialog',{name:'Edit connection',exact:true});
  await editor.waitFor();await check('editor',editor);
  await editor.getByLabel('Server URL',{exact:true}).focus();await page.keyboard.press('Tab');
  assert.equal(await editor.getByLabel('Replacement bearer token',{exact:true}).evaluate(el=>el===document.activeElement),true);
  await editor.getByRole('button',{name:'Save',exact:true}).scrollIntoViewIfNeeded();
  const saveBounds=await editor.getByRole('button',{name:'Save',exact:true}).boundingBox();
  assert.ok(saveBounds.y>=0&&saveBounds.y+saveBounds.height<=page.viewportSize().height);
  if(width===320)await check('editor-actions',editor);
  await page.keyboard.press('Escape');await editor.waitFor({state:'hidden'});
  await section.getByRole('button',{name:/^Check connection /}).click();
  const preview=page.getByRole('dialog');await preview.getByText('1 tool available',{exact:true}).waitFor();
  await check('preview',preview);
});
