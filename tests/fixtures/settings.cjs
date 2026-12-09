// Real React settings with synthetic accounts only. Shared by browser checks and local visual review.
const path = require('node:path');
const os = require('node:os');
const fs = require('node:fs/promises');
const {randomUUID} = require('node:crypto');
const personalPath = '/api/connections/slack/personal';
const mcpConnection = (patch={}) => ({
  id:'12345678-1234-1234-1234-123456789abc',name:'Research gateway',kind:'mcp',owner_id:'viewer',
  shared:false,read_only:true,enabled:true,revision:1,source:null,
  policy:{require_approval:true,use_proactively:false,allowed_tools:['lookup'],product:null,mcp:{url:'https://gateway.example.com/mcp',transport:'streamable_http'}},
  ...patch,
});
const gatewayConnection = (patch={}) => mcpConnection({
  name:'Personal LiteLLM',kind:'litellm',
  policy:{require_approval:true,use_proactively:false,allowed_tools:null,product:null,mcp:null,
    gateway:{url:'https://gateway.example.com',skills:true,mcp:true},
    gateway_discovery:{skills:{status:'ready',count:2,message:''},mcp:{status:'ready',count:3,message:''},skill_catalog:[]}},
  ...patch,
});
function defaults() {
  return {
    requests: [], individual: true, role:'admin', userId:'viewer', connections:[], gatewaySignIn:false,
    personalApps: [['linear','Linear'],['notion','Notion'],['github','GitHub'],['google_calendar','Google Calendar'],['gmail','Gmail']].map(([provider,name])=>({
      provider,name,configured:['linear','notion'].includes(provider),connected:false,connection_id:null,
      revision:0,use_proactively:true,attention_status:'disabled',
    })),
    general: {delivery_mode:'when_idle',connection_ids:null,personal_instructions:'',personal_instructions_revision:0},
    organizationConnections:[{id:'slack',connected:true,enabled:true,read_only:true,label:'Example workspace',identity:'Workspace app',tools:[],check_status:'healthy',checked_at:'2026-10-19T10:00:00Z'}],
    gatewayDefaults:{url:'https://gateway.example.com/v1'},gatewayDiscovery:gatewayConnection().policy.gateway_discovery,
    connectionCheck:{tool_count:1,tools:[{name:'lookup',description:'Search the synthetic research catalog.'}]},
    personal: {available:true,connected:true,oauth_configured:true,label:'Example workspace · alex',health:'healthy',effective_source:'personal',limitation:'Personal Slack reads require your private web chat.',
      connection_id:'personal-slack-owner',revision:1,use_proactively:false,
      attention:{eligible:true,reason:null,use_proactively:false,status:'disabled',readable_tools:['search','channel','thread'],consent_revision:0}},
    learning:{available:true,
      personal:{enabled:false,revision:0,can_manage:true,pending:0,learned:0,last_status:null,last_saved_count:0},
      organization:{enabled:false,revision:0,can_manage:true,pending:0,learned:0,last_status:null,last_saved_count:0}},
    memory: {source:'canonical',scope:{kind:'personal',owner_id:'viewer'},preferences:{enabled:true,auto_save:true,revision:1},
      capabilities:{read:true,create:true,update:true,delete:true,preferences:true},
      runtime:{recall:true,auto_save:true,background_review:true,note:'Saved preferences are separate from native pipeline availability.'},
      review:{enabled:true},note:'Canonical encrypted notes and revisions are retained. Unknown team/connection scopes are not remapped.',
      memories:[{id:'a'.repeat(32),key:'style',title:'Keep project updates concise',content:'Lead with the result and include useful next steps.',kind:'preference',revision:1,updated_at:'2026-10-19T10:00:00Z'}]},
  };
}
function report() {
  const metric={samples:24,mean_ms:1200,p50_ms:900,p95_ms:2400,max_ms:3000,pending:0,missing:0,excluded:0,total:24};
  const summary={turns:24,sessions:8,sessions_active:8,sessions_created:5,requests:48,total_tokens:120000,cost_usd:3.2,pricing_status:'priced',latency_samples:24,mean_latency_ms:25000,p50_latency_ms:21000,p95_latency_ms:40000,prs_created:2,prs_merged:1,pr_status_counts:{open:1,draft:0,closed:0,merged:1,unknown:0}};
  return {rows:[],total:0,offset:0,limit:50,models:['test-model'],users:[],summary,series:[{date:'2026-10-19',...summary}],capabilities:{reported_costs:true,unified_billing:true,pr_analytics:true},
    performance:{dispatch:metric,cards:{startup:metric,queue:metric,broker:metric,computer:metric},
      breakdown:{samples:24,api_to_worker_ms:metric,worker_to_broker_ms:metric,broker_to_dispatch_ms:metric,api_to_dispatch_ms:metric},
      computer:{cold:metric,restore:metric,reuse:metric,requested:24,failed:0,pending:0}}};
}
async function settingsFixture() {
  const {createServer} = await import('vite');
  const fixture = {state:defaults(),reset(){this.state=defaults();}};
  const cache = await fs.mkdtemp(path.join(os.tmpdir(),'moyai-settings-'));
  const server = await createServer({configFile:path.resolve('native/web/vite.config.ts'),cacheDir:cache,server:{host:'127.0.0.1',port:0,strictPort:false},plugins:[{
    name:'settings-fixture',configureServer(vite){vite.middlewares.use(async(req,res,next)=>{
      const url=new URL(req.url,'http://localhost');
      if(url.pathname==='/settings-props.html'){
        const html=await vite.transformIndexHtml(url.pathname,`<!doctype html><html><body><div id="settings-root"></div><script type="module">
          import React from "react";
          import {createRoot} from "react-dom/client";
          import {SettingsPage} from "/settings/settings.tsx";
          import "/@fs/${path.resolve('frontend/theme.css')}";
          const root=createRoot(document.getElementById("settings-root"));
          window.renderSettingsUser=user=>root.render(React.createElement(SettingsPage,{
            user,page:"admin",sidebarCollapsed:false,
            onNavigate(){},onBack(){},onStartPrivateChat(){},onToggleSidebar(){},onPreferences(){}
          }));
          window.renderSettingsUser({id:"viewer",name:"Alex Example",role:"admin",individual:true});
        </script></body></html>`);
        res.writeHead(200,{'Content-Type':'text/html','Cache-Control':'no-store'});return res.end(html);
      }
      if(!url.pathname.startsWith('/api/'))return next();
      const state=fixture.state;let raw='';for await(const chunk of req)raw+=chunk;
      const body=raw?JSON.parse(raw):null;
      state.requests.push({path:url.pathname,method:req.method,body});
      const json=(value,status=200)=>{res.writeHead(status,{'Content-Type':'application/json','Cache-Control':'no-store'});res.end(JSON.stringify(value));};
      if(url.pathname==='/api/me')return json({user:{id:state.userId,name:'Alex Example',role:state.role,individual:state.individual},csrf:'fixture-csrf',models:['test-model'],default_model:'test-model'});
      if(url.pathname==='/api/auth/config')return json({password_enabled:true,google_enabled:false,entra_enabled:false,okta_enabled:false,access_enabled:false,gateway_enabled:state.gatewaySignIn});
      if(url.pathname==='/api/bot-access-requests')return json({items:[],next_cursor:null,total:0});
      if(url.pathname==='/api/bot-peer-access-requests')return json({items:[],next_cursor:null,total:0});
      if(url.pathname==='/api/personal-connections'){
        if(state.personalAppsGate)await state.personalAppsGate;
        return state.personalAppsError?json({detail:'Temporarily unavailable'},503):json(state.personalApps);
      }
      const appMatch=url.pathname.match(/^\/api\/personal-connections\/([^/]+)(\/oauth|\/attention)?$/);
      if(appMatch){
        if(state.personalAppMutationGate)await state.personalAppMutationGate;
        if(state.personalAppMutationError)return json({detail:'Try again'},502);
        const row=state.personalApps.find(item=>item.provider===appMatch[1]);
        if(!row)return json({detail:'Not found'},404);
        if(req.method==='PATCH'&&appMatch[2]==='/attention'){
          if(body.revision!==row.revision)return json({detail:'Connection changed'},409);
          Object.assign(row,{revision:row.revision+1,use_proactively:body.use_proactively,attention_status:body.use_proactively?'pending':'disabled'});
          return json({revision:row.revision,use_proactively:row.use_proactively});
        }
        if(req.method==='DELETE'){Object.assign(row,{connected:false,connection_id:null});return json({connected:false});}
        return json({url:`https://provider.example.test/authorize?provider=${row.provider}`});
      }
      if(url.pathname==='/api/gateway/defaults'){
        if(state.gatewayDefaultsGate)await state.gatewayDefaultsGate;
        return json(state.gatewayDefaults);
      }
      if(url.pathname==='/api/history/sessions')return json({sessions:[],ancestors:[],has_more:false});
      if(['/api/session-folders','/api/sessions'].includes(url.pathname))return json([]);
      if(url.pathname==='/api/connections'){
        if(state.connectionsError)return json({detail:'Connections could not be loaded.'},503);
        if(req.method==='POST'){
          if(state.connectionSaveError)return json({detail:state.connectionSaveError},422);
          const {credential,clear_credential,...metadata}=body;
          const row=mcpConnection({...metadata,id:randomUUID(),owner_id:state.userId,policy:{allowed_tools:null,require_approval:true,product:null,mcp:null,...body.policy}});
          if(row.kind==='litellm')row.policy.gateway_discovery=state.gatewayDiscovery;
          if(row.policy.use_proactively)row.attention={eligible:true,reason:null,use_proactively:true,status:'pending',readable_tools:['lookup']};
          state.connections.push(row);return json(row);
        }
        return json(state.connections);
      }
      const attentionMatch=url.pathname.match(/^\/api\/connections\/([^/]+)\/attention$/);
      if(attentionMatch&&req.method==='PATCH'){
        const row=state.connections.find(item=>item.id===attentionMatch[1])??(state.personal.connection_id===attentionMatch[1]?state.personal:null);
        if(!row)return json({detail:'Connection not found.'},404);
        if(state.attentionGate)await state.attentionGate;
        if(body.revision!==row.revision)return json({detail:'Connection changed.'},409);
        if(row.policy){row.revision++;row.policy.use_proactively=body.use_proactively;}
        else{
          if(body.consent_revision!==row.attention.consent_revision)return json({detail:'Consent changed.'},409);
          row.attention.consent_revision++;
          row.use_proactively=body.use_proactively;
        }
        row.attention={...row.attention,use_proactively:body.use_proactively,status:body.use_proactively?'pending':'disabled'};
        return json({revision:row.revision,attention:row.attention});
      }
      const connectionMatch=url.pathname.match(/^\/api\/connections\/([^/]+)(\/check)?$/);
      if(connectionMatch){
        const row=state.connections.find(item=>item.id===connectionMatch[1]);
        if(!row)return json({detail:'Connection not found.'},404);
        if(connectionMatch[2]){
          if(state.connectionCheckGate)await state.connectionCheckGate;
          if(state.connectionCheckError)return json({detail:state.connectionCheckError},state.connectionCheckStatus||502);
          return json(state.connectionCheck);
        }
        if(req.method==='PUT'){
          if(state.connectionSaveGate)await state.connectionSaveGate;
          if(state.connectionSaveError)return json({detail:state.connectionSaveError},422);
          const {credential,clear_credential,...metadata}=body;
          Object.assign(row,metadata,{revision:row.revision+1});
          if(row.kind==='litellm'&&row.enabled)row.policy.gateway_discovery=state.gatewayDiscovery;
          return json(row);
        }
      }
      if(url.pathname==='/api/settings/performance')return json(report());
      if(url.pathname==='/api/settings/billing')return json({activity:report()});
      if(url.pathname==='/api/settings/general'){
        if(req.method==='PATCH'){
          if(state.generalGate)await state.generalGate;
          if(state.generalError)return json({detail:state.generalError},409);
          if(body.personal_instructions!==undefined){
            if(body.personal_instructions_revision!==state.general.personal_instructions_revision)return json({detail:'Personal instructions changed elsewhere. Reload saved instructions before saving.'},409);
            Object.assign(state.general,body,{personal_instructions_revision:body.personal_instructions_revision+1});
          }else Object.assign(state.general,body);
        }
        return json(state.general);
      }
      if(url.pathname==='/api/pull-requests/statuses')return json({});
      if(url.pathname==='/api/skills')return json({skills:state.gatewaySkills||[],has_more:false});
      if(url.pathname===personalPath){
        if(state.personalError)return json({detail:'Slack status is temporarily unavailable.'},503);
        if(req.method==='DELETE')state.personal={...state.personal,connected:false,health:'absent',label:'',effective_source:'organization',connection_id:null,use_proactively:false,
          attention:{...state.personal.attention,eligible:false,reason:'disconnected',use_proactively:false,status:'disabled'}};
        return json(state.personal);
      }
      if(url.pathname===personalPath+'/check')return state.checkError?json({detail:'Reconnect your Slack account to restore access.'},409):json(state.personal);
      if(url.pathname===personalPath+'/oauth')return json({url:'/?fixture-oauth=1#settings/personal-slack'});
      if(url.pathname==='/api/product/memory')return json(state.memory);
      if(url.pathname==='/api/product/memory/preferences'){
        state.memory.preferences={...state.memory.preferences,...body,revision:state.memory.preferences.revision+1};
        state.memory.runtime={...state.memory.runtime,recall:body.enabled,auto_save:body.enabled&&body.auto_save};return json(state.memory.preferences);
      }
      if(url.pathname.startsWith('/api/product/skills')){
        const skills=state.productSkills||(state.productSkills=[]),current=skills.find(row=>url.pathname.endsWith('/'+row.id)||row.id===body?.skill_id);
        const file=url.pathname.match(/^\/api\/product\/skills\/([^/]+)\/files\/(.+)$/);
        if(file){res.writeHead(200,{'Content-Type':'text/plain'});return res.end(skills.find(row=>row.id===file[1]).supporting_files[decodeURIComponent(file[2])]);}
        if(req.method==='POST')skills.push({id:'a'.repeat(31)+skills.length,revision:1,archived:false,icon:'auto',created_at:'2026-12-07T00:00:00Z',updated_at:'2026-12-07T00:00:00Z',
          reference:(body.scope==='organization'?'org:':'personal:')+body.name,can_manage:false,source:'canonical',...body});
        else if(req.method==='PUT')Object.assign(current,body,{supporting_files:body.supporting_files??current.supporting_files,revision:current.revision+1,archived:false});
        else if(req.method==='DELETE')Object.assign(current,{revision:current.revision+1,archived:true});
        else if(current)return json({...current,files:Object.entries(current.supporting_files||{}).map(([path,text])=>({path,size:text.length,characters:text.length,sha256:'0'.repeat(64)})),capabilities:{read:true},note:''});
        else return json({source:'canonical',capabilities:{read:true},note:'Internal migration note',has_more:false,next_offset:null,
          skills:skills.filter(row=>url.searchParams.get('archived')==='true'||!row.archived)});
        return json({id:(current||skills.at(-1)).id,revision:(current||skills.at(-1)).revision,archived:(current||skills.at(-1)).archived,source:'canonical'});
      }
      if(url.pathname.startsWith('/api/product/skill-learning')){
        if(state.learningError)return json({detail:'Learning settings changed. Refresh and try again.'},409);
        if(req.method==='PUT'){
          const scope=url.pathname.split('/').at(-1);
          if(!state.learning[scope]?.can_manage)return json({detail:'Learning access changed.'},403);
          state.learning[scope]={...state.learning[scope],enabled:body.enabled,revision:body.revision+1};
        }
        return json(state.learning);
      }
      if(url.pathname==='/api/product/connections')return json(state.organizationConnections);
      if(/^\/api\/connections\/(slack|linear|github)\/oauth$/.test(url.pathname)){
        if(state.organizationOAuthError)return json({detail:state.organizationOAuthError},409);
        return json({url:`/?fixture-provider=${url.pathname.split('/')[3]}#settings/admin`});
      }
      if(url.pathname==='/api/settings/admin/billing')return json({mode:'message_sender',includes_tool_access:true,revision:1});
      if(url.pathname==='/api/credentials')return json({secrets:[],providers:[{id:'generic',name:'Other service'}],capabilities:{create:true,update:true,delete:true,native_execution:true,scopes:['personal','organization'],lifetimes:['persistent','session']},note:'Internal migration note'});
      if(url.pathname==='/api/product/automations')return json({source:'canonical_product',automations:[],next_offset:null,capabilities:{create:false},event_choices:{}});
      if(url.pathname==='/api/settings/users')return json({source:'product',users:[],capabilities:{roles:true},note:'Internal migration note'});
      return json({detail:'Fixture route missing: '+url.pathname},404);
    });},
  }]});
  await server.listen();fixture.base=`http://127.0.0.1:${server.httpServer.address().port}`;
  fixture.close=async()=>{await server.close();await fs.rm(cache,{recursive:true,force:true});};return fixture;
}
module.exports={settingsFixture,personalPath,mcpConnection,gatewayConnection};
if(require.main===module)settingsFixture().then(fixture=>console.log(fixture.base));
