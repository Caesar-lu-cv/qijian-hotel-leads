const {ref,computed,watch}=Vue
const msg=ElementPlus.ElMessage
Vue.createApp({setup(){
 const tabs=['线索总览','采集中心','系统设置'],stages=['未联系','已联系','有意向','已成交','暂缓']
 const sources={news:'新闻',osm:'OSM',import:'本地导入'}
 const fields={defaultProvince:'省份',defaultCity:'城市',queue:'轮换城市列表',amapKey:'高德 Key',baiduAk:'百度 AK'}
 const checking=ref(false),phone=ref(''),phoneDialog=ref(false),result=ref('')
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
 const tab=ref(0),rows=ref([]),runs=ref([]),q=ref(''),stage=ref(''),filter=ref(0),page=ref(1),selected=ref([]),edit=ref({}),visible=ref(false),source=ref('news'),minutes=ref(0),cfg=ref({}),state=ref({})
 const groups=computed(()=>[rows.value,rows.value.filter(r=>r.openingCandidate),rows.value.filter(r=>r.phones.length),rows.value.filter(r=>r.stage===stages[0])])
 const filtered=computed(()=>groups.value[filter.value].filter(r=>(!stage.value||r.stage===stage.value)&&[r.name,r.city,r.address,...r.phones].join(' ').toLowerCase().includes(q.value.trim().toLowerCase())))
 watch([filter,q,stage],()=>page.value=1)
 const active=computed(()=>!!(state.value.busy||state.value.next))
 async function call(name,data={}){
   try{
    const res=await hotel.call(name,JSON.parse(JSON.stringify(data)))
    if(res.statusCode>=400)throw Error(res.message)
    return res
   }catch(e){msg.error(e.message);throw e}
 }
 async function refresh(){const data=await call('list');rows.value=data.rows;runs.value=data.runs;page.value=Math.min(page.value,Math.ceil(rows.value.length/12)||1)}
 async function poll(){const prev=state.value;state.value=await call('status');if(!state.value.busy&&(prev.busy||prev.log!==state.value.log))await refresh()}
 async function start(s){if(await call('start',{source:s,rotate:rotate.value,queue:cfg.value.queue,city:cfg.value.defaultCity,province:cfg.value.defaultProvince,minutes:minutes.value})){tab.value=1;await poll()}}
 async function save(){await call('save',edit.value);visible.value=false;await refresh();msg.success('跟进已保存')}
 async function settings(){cfg.value=await call('settings',{...cfg.value,save:true});msg.success('设置已保存')}
 async function download(){const n=await call('export',{ids:(selected.value.length?selected.value:filtered.value).map(r=>r.leadId)});if(n)msg.success('已导出 '+n+' 条，含 Excel 和 CSV')}
 call('settings').then(c=>cfg.value=c)
 poll();setInterval(poll,1500)
 return {checking,phone,phoneDialog,result,restore,manual,rotate,tabs,stages,sources,fields,tab,rows,runs,q,stage,filter,page,selected,edit,visible,source,minutes,cfg,state,groups,filtered,active,call,start,save,settings,download}
}}).use(ElementPlus).mount('#app')
