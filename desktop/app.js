const {ref,computed,watch,nextTick}=Vue
const msg=ElementPlus.ElMessage
Vue.createApp({setup(){
 const tabs=['线索总览','新增数据','采集中心','系统设置'],stages=['未联系','已联系','有意向','已成交','暂缓']
 const sources={news:'新闻',osm:'OSM',ctrip:'携程',amap:'高德',boss:'BOSS 直聘',fliggy:'飞猪',dianping:'大众点评',import:'本地导入'}
 const fields={defaultProvince:'省份',defaultCity:'城市',queue:'轮换城市列表',bossQuery:'BOSS 搜索词',amapKey:'高德 Key',baiduAk:'百度 AK',fliggyUrl:'飞猪列表网址',dianpingUrl:'点评列表网址'}
 const checking=ref(false),phone=ref(''),phoneDialog=ref(false),result=ref('')
 const amapTesting=ref(false),amapResult=ref('')
 const appVersion=ref('')
 const addVisible=ref(false),adding=ref(false),newLead=ref({}),addedId=ref(''),addFeedback=ref('')
 const newData=ref({run:null,rows:[]}),newRunId=ref(''),newSelected=ref([]),listNewIds=ref([]),latestRunId=ref('')
 const preferRunId=ref(''),taskSource=ref(''),lastDone=ref({source:'',summary:''})
 function openAdd(){
   newLead.value={name:'',province:cfg.value.defaultProvince||'',city:cfg.value.defaultCity||'',address:'',phone:'',notes:''}
   addVisible.value=true
 }
 async function addLead(){
   if(adding.value)return
   if(!newLead.value.name?.trim()||!newLead.value.city?.trim())return msg.warning('请填写酒店名称和城市')
   adding.value=true
   try{
     const saved=await call('addlead',newLead.value)
     addVisible.value=false
     tab.value=0;filter.value=0;q.value='';stage.value='';selected.value=[]
     await refresh();await nextTick()
     addedId.value=saved.leadId
     page.value=Math.max(1,Math.floor(filtered.value.findIndex(r=>r.leadId===saved.leadId)/12)+1)
     addFeedback.value=saved.created?'已新增「'+saved.name+'」，已定位到列表。':'「'+saved.name+'」已存在，未重复新增，已定位到原记录。'
     msg[saved.created?'success':'info'](addFeedback.value)
   }catch{}finally{adding.value=false}
 }
 const leadRowClass=({row})=>row.leadId===addedId.value?'added-lead':''
 const newIdSet=computed(()=>new Set(listNewIds.value))
 async function loadNewData(runId){
   try{
     const r=await call('newdata',{runId:runId||''})
     newData.value={run:r.run,rows:r.rows}
     newRunId.value=r.run?.runId||''
     newSelected.value=[]
   }catch{}
 }
 function preferredRun(){return preferRunId.value&&runs.value.some(r=>r.runId===preferRunId.value)?preferRunId.value:''}
 function pickRun(id){preferRunId.value='';loadNewData(id)}
 function quickSource(s){source.value=s;tab.value=2}
 function runLabel(r){return new Date(r.startedAt).toLocaleString()+' · '+(sources[r.source]||r.source)+(r.city?' '+r.city:'')+' · 新增 '+(r.created??0)+(r.mode==='baseline'?'（基线）':'')+(r.status==='failed'?' · 失败':r.status==='partial'?' · 部分失败':r.status==='running'?' · 运行中':r.status==='stopped'?' · 已停止':'')}
 async function exportNew(){
   const ids=(newSelected.value.length?newSelected.value:newData.value.rows).map(r=>r.leadId)
   if(!ids.length)return msg.info('当前轮次没有新增数据')
   const n=await call('export',{ids,kind:'new',runId:newRunId.value})
   if(n)msg.success('已导出新增数据 '+n+' 条，含 Excel 和 CSV')
 }
 async function restore(online){
   const ids=(selected.value.length?selected.value:filtered.value).filter(r=>!r.phones.length).map(r=>r.leadId)
   if(!ids.length)return msg.info('范围内没有缺少电话的酒店')
   if(online){
     if(ids.length>20)return msg.warning('请先勾选最多 20 条无电话的酒店')
     try{await ElementPlus.ElMessageBox.confirm('将向已配置的地图服务查询这 '+ids.length+' 家酒店的名称和城市，仅补同城唯一同名结果。','确认查询',{confirmButtonText:'查询',cancelButtonText:'取消'})}catch{return}
   }
   checking.value=true
   try{
    const r=await call('phones',{ids,online})
    result.value='原记录恢复 '+r.restored+' 家，官网目录 '+r.official+' 家，地图补全 '+r.maps+' 家，仍缺 '+r.missing+' 家，接口异常 '+r.errors+' 次'
    await refresh()
   }finally{checking.value=false}
 }
 async function manual(){
   if(edit.value.phones.length){try{await ElementPlus.ElMessageBox.confirm('将替换当前电话，请确认已核对酒店及号码。','更正电话',{confirmButtonText:'替换',cancelButtonText:'取消'})}catch{return}}
   await call('manual',{id:edit.value.leadId,phone:phone.value});await refresh()
   edit.value={...edit.value,...{phones:rows.value.find(r=>r.leadId===edit.value.leadId).phones,contact:{origin:'人工核对'}}}
   phone.value='';msg.success('电话已保存')
 }
 const rotate=ref(false)
 const tab=ref(0),rows=ref([]),runs=ref([]),q=ref(''),stage=ref(''),filter=ref(0),page=ref(1),selected=ref([]),edit=ref({}),visible=ref(false),source=ref('news'),minutes=ref(0),cfg=ref({}),state=ref({}),ctripTimeout=ref(1800),maxHotels=ref('')
 const groups=computed(()=>[rows.value,rows.value.filter(r=>r.openingCandidate),rows.value.filter(r=>r.phones.length),rows.value.filter(r=>r.stage===stages[0]),rows.value.filter(r=>newIdSet.value.has(r.leadId))])
 const newRuns=computed(()=>runs.value.filter(r=>r.mode!=='baseline'))
 const filtered=computed(()=>groups.value[filter.value].filter(r=>(!stage.value||r.stage===stage.value)&&[r.name,r.city,r.address,...r.phones].join(' ').toLowerCase().includes(q.value.trim().toLowerCase())))
 watch([filter,q,stage],()=>page.value=1)
 watch(tab,t=>{if(t===1)loadNewData(preferredRun())})
 const active=computed(()=>!!(state.value.busy||state.value.next))
 const channelState=computed(()=>{
   const s=source.value,c=cfg.value||{}
   if(active.value)return {type:'warning',label:'运行中',detail:(state.value.place?state.value.place+'：':'')+(state.value.summary||'正在采集…'),next:'等它跑完即可，完成后进「新增数据」看本轮新增；要中断点「停止」。'}
   if(s==='amap'){
     if(!c.hasKey&&!(c.amapKey||'').trim())return {type:'warning',label:'未配置 Key',detail:'高德渠道需要高德开放平台的「Web服务」Key，目前还没填。',next:'在下方点「去申请高德 Key」→ 粘贴 Key → 点「测试 Key」显示可用后点「开始」。'}
     if(amapResult.value&&!/可用/.test(amapResult.value))return {type:'danger',label:'Key 未通过',detail:amapResult.value,next:'按提示修正 Key 后重新点「测试 Key」，通过后再点「开始」。'}
     return {type:'success',label:'就绪',detail:'高德 Key 已配置，可直接采集。',next:'选好省份城市后点上方「开始」，无需登录。'}
   }
   if(s==='ctrip'){
     if(!c.hasCtripCookie)return {type:'warning',label:'未登录',detail:'携程需要先在本机登录窗口完成登录和验证，目前还没保存登录态；登录态只保存在本机，登录一次后按城市采集会自动复用。',next:'点下方「打开官网登录」，在弹出的携程登录窗口完成登录，回到面板点「我已登录完成」，再选城市点「开始」；也可直接点「登录并开始采集」一步完成。'}
     if(needsVerify.value)return {type:'warning',label:'需要验证',detail:'携程上次采集时要求重新登录或验证，保存的登录态可能已经过期。',next:'点下方「打开官网登录」重新登录并完成验证，回到面板点「我已登录完成」，再点「开始」。'}
     return {type:'success',label:'已保存',detail:'携程登录态已保存在本机，后续采集会自动复用；若平台提示过期或需要验证，面板会给出提示，重新登录一次即可。',next:'选好省份城市后点「开始」（携程按所选城市自动采集，不用填列表网址）。'}
   }
   if(['boss','fliggy','dianping'].includes(s)){
     const key={boss:'hasBossCookie',fliggy:'hasFliggyCookie',dianping:'hasDianpingCookie'}[s]
     if(!c[key])return {type:'warning',label:'需要登录',detail:sources[s]+' 需要先在本机登录窗口完成登录和平台验证，目前还没保存登录态。',next:'点下方「打开官网登录」完成登录后回到面板点「我已登录完成」，再点「开始」；或直接点「登录并开始采集」一步完成。'}
     if(needsVerify.value)return {type:'warning',label:'需要验证',detail:sources[s]+' 上次采集时要求重新登录或验证，保存的登录态可能已经过期。',next:'点下方「打开官网登录」重新登录并完成验证，回到面板点「我已登录完成」，再点「开始」。'}
     return {type:'success',label:'登录态已保存',detail:'登录态只保存在本机，能否使用以平台响应为准；若平台提示过期或验证失败，重新登录一次即可。',next:s==='dianping'?'选好城市后点「开始」（列表网址留空会自动按城市生成，不用管）。':'选好城市后点「开始」；飞猪列表网址留空会自动按所选城市生成酒店列表页。'}
   }
   if(s==='import')return {type:'info',label:'等待选文件',detail:'本地导入不需要登录或 Key。',next:'点上方「开始」后在弹窗里选择 CSV / JSON / JSONL 名单文件。'}
   return {type:'info',label:'就绪',detail:(sources[s]||s)+' 不需要登录或 Key。',next:'选好省份城市后点上方「开始」。'}
 })
 const needsVerify=computed(()=>{
   const d=lastDone.value
   if(active.value||!d||d.source!==source.value)return false
   return /登录态.{0,6}(过期|失效)|登录已过期|需要(重新)?登录|需要验证|重新登录|登录\/验证|验证码|人机验证|安全校验|AUTH_REQUIRED|CAPTCHA_REQUIRED|引擎退出码 3|会话轮换次数用尽|限流/.test(d.summary||'')
 })
 const lastFailAdvice=computed(()=>{
   const d=lastDone.value
   if(active.value||!d||d.source!==source.value||!/失败/.test(d.summary||''))return ''
   return platformGuide.humanError(d.summary,source.value)
 })
 async function call(name,data={}){
   try{
    const res=await hotel.call(name,JSON.parse(JSON.stringify(data)))
    if(res.statusCode>=400)throw Error(res.message)
    return res
   }catch(e){msg.error(platformGuide.humanError(e.message,source.value));throw e}
 }
 async function refresh(){const data=await call('list');const prevLatest=latestRunId.value;rows.value=data.rows;runs.value=data.runs;listNewIds.value=data.newIds||[];latestRunId.value=data.latestRun?.runId||'';page.value=Math.min(page.value,Math.ceil(rows.value.length/12)||1);if(tab.value===1){const fixed=preferredRun();const follow=fixed||((!newRunId.value||newRunId.value===prevLatest||!runs.value.some(r=>r.runId===newRunId.value))?'':newRunId.value);await loadNewData(follow)}}
 async function poll(){const prev=state.value;state.value=await call('status');const was=!!(prev.busy||prev.next),now=!!(state.value.busy||state.value.next);if(!now&&(was||prev.log!==state.value.log)){await refresh();if(was&&!now){lastDone.value={source:taskSource.value,summary:state.value.summary||''};const done=runs.value.filter(r=>r.status!=='running'&&r.mode!=='baseline').slice().sort((a,b)=>String(b.startedAt||'').localeCompare(String(a.startedAt||'')))[0];preferRunId.value=done?done.runId:'';if(tab.value===1)await loadNewData(preferRunId.value)}}}
 function applySettings(res){cfg.value={...cfg.value,...res,amapKey:'',baiduAk:''}}
 async function start(s){
   if(s==='amap'&&!cfg.value.amapKey&&!cfg.value.hasKey)return msg.warning('请先填写高德 Web 服务 Key（可点「去申请高德 Key」）')
   if(s==='ctrip'&&!cfg.value.hasCtripCookie)return msg.warning('携程还没登录：先点下方「打开官网登录」完成登录，回到面板点「我已登录完成」后再点「开始」；或直接点「登录并开始采集」一步完成。')
   if(!['import','sample'].includes(s)){
     if(platformGuide.isPlatform(s)&&cfg.value[s+'Url']){const error=platformGuide.validate(s,cfg.value[s+'Url']);if(error)return msg.warning(error)}
     try{applySettings(await call('settings',{...cfg.value,save:true}))}catch(e){return}
   }
   if(await call('start',{source:s,rotate:rotate.value,queue:cfg.value.queue,city:cfg.value.defaultCity,province:cfg.value.defaultProvince,minutes:minutes.value})){preferRunId.value='';taskSource.value=s;tab.value=2;await poll()}
 }
 async function testAmap(){
   if(amapTesting.value)return
   amapTesting.value=true;amapResult.value=''
   try{
     applySettings(await call('settings',{...cfg.value,save:true}))
     const r=await call('testamap',{})
     amapResult.value=r.message||(r.ok?'Key 可用':'Key 不可用，请检查后重试')
     msg[r.ok?'success':'error'](amapResult.value)
   }catch{}finally{amapTesting.value=false}
 }
 async function save(){await call('save',edit.value);visible.value=false;await refresh();msg.success('跟进已保存')}
 async function settings(){applySettings(await call('settings',{...cfg.value,save:true}));msg.success('设置已保存')}
 async function siteLogin(andStart=false){
   const s=source.value,label=sources[s]
   if(!['boss','fliggy','dianping','ctrip'].includes(s))return call('site',{source:s})
   try{await call('loginstart',{source:s,city:cfg.value.defaultCity})}catch(e){return}
   try{
     const how=s==='ctrip'?'携程官方登录页（手机号验证码或携程 App 扫码）':s==='boss'?'BOSS 直聘页面（手机扫码）':label+' 官方登录页'
     await ElementPlus.ElMessageBox.confirm('已打开专用登录窗口。请在刚弹出的浏览器里完成 '+how+' 登录，登录成功后回到这里点「我已登录完成」。','登录 '+label,{confirmButtonText:'我已登录完成',cancelButtonText:'稍后再说',closeOnClickModal:false})
   }catch{
     try{await hotel.call('logindone')}catch{}
     return
   }
   try{
      const r=await call('logindone')
      msg.success(r.message||'登录态已保存')
      applySettings(await call('settings'))
      lastDone.value={source:'',summary:''}
      if(andStart){msg.info('登录态已保存，正在开始采集 '+label);await start(s)}
   }catch(e){}
 }
 async function download(){const n=await call('export',{ids:(selected.value.length?selected.value:filtered.value).map(r=>r.leadId)});if(n)msg.success('已导出 '+n+' 条，含 Excel 和 CSV')}
 call('settings').then(c=>cfg.value=c)
 call('version').then(r=>{appVersion.value=(r&&r.version)||''}).catch(()=>{})
 poll();setInterval(poll,1500)
  return {platformGuide,addVisible,adding,newLead,addedId,addFeedback,openAdd,addLead,leadRowClass,newData,newRunId,newSelected,newIdSet,newRuns,loadNewData,runLabel,exportNew,checking,phone,phoneDialog,result,restore,manual,rotate,tabs,stages,sources,fields,tab,rows,runs,q,stage,filter,page,selected,edit,visible,source,minutes,cfg,state,groups,filtered,active,call,start,save,settings,siteLogin,download,ctripTimeout,maxHotels,amapTesting,amapResult,testAmap,quickSource,pickRun,preferredRun,channelState,lastFailAdvice,needsVerify,appVersion}
}}).use(ElementPlus).mount('#app')
