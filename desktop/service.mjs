import {setupPhones} from './phones.mjs'
import {buildCityQueue} from '../src/leads/rotation.mjs'
import Fastify from 'fastify'
import {createStore,ingestObservation} from '../src/leads/store.mjs'
import {cleanText,normalizeCity,normalizeProvince,normalizeNameKey,dedupeKeys,phonesFrom} from '../src/leads/normalize.mjs'
import {exportLeads} from '../src/leads/export.mjs'
import {spawn} from 'node:child_process'
import path from 'node:path'
import fs from 'node:fs'
import {ROOT,readAppVersion} from '../src/leads/config.mjs'
import {verifyAmapKey} from '../src/leads/sources/amap.mjs'
import {buildDianpingCityUrl} from '../src/leads/sources/dianping.mjs'
import {FLIGGY_DEFAULT_URL} from '../src/leads/sources/fliggy.mjs'

const NO_PROXY_LIST=[process.env.NO_PROXY||process.env.no_proxy||'','zhipin.com','.zhipin.com','www.zhipin.com'].filter(Boolean).join(',')

export async function service(dir,ui){
  process.env.DATABASE_URL=''
  fs.mkdirSync(dir,{recursive:true})
  const db=await createStore({dataDir:dir})
  const api=Fastify()
  // 界面/接口用的版本号：主进程传进来的 app.getVersion() 优先，否则运行时从 package.json 读取（不写死）
  const appVersion=String((ui&&ui.version)||readAppVersion()||'')
  api.post('/version',async()=>({version:appVersion}))
  db.db.exec("CREATE TABLE IF NOT EXISTS follow(id TEXT PRIMARY KEY, stage TEXT, memo TEXT)")
  const file=path.join(dir,'leads.json')
  const config=()=>fs.existsSync(file)?JSON.parse(fs.readFileSync(file,'utf8')):{defaultProvince:'河南',defaultCity:'郑州'}
  let summary='',place='',task,log='',timer,next=0,delay=0,stopping=false,login=null,loginLog='',justFinishedRunId=''
  // 面板城市队列进度持久化：上次跑到队列里第几个城市，下次启动/下次开始从这里继续，队列跑完再回绕到第一个
  const CITY_CURSOR_KEY='panel|city-queue'
  const sameCityQueue=(a,b)=>Array.isArray(a)&&Array.isArray(b)&&a.length===b.length&&a.every((c,i)=>c&&b[i]&&c.province===b[i].province&&c.city===b[i].city)
  async function loadCityIndex(cities){
    if(!Array.isArray(cities)||cities.length<=1)return 0
    try{
      const s=await db.getCursor(CITY_CURSOR_KEY)
      if(s&&sameCityQueue(s.queue,cities)&&Number.isInteger(s.index)&&s.index>=0&&s.index<cities.length)return s.index
    }catch{}
    return 0
  }
  async function saveCityIndex(cities,i){
    if(!Array.isArray(cities)||cities.length<=1)return
    try{await db.setCursor(CITY_CURSOR_KEY,{queue:cities,index:((i%cities.length)+cities.length)%cities.length,updatedAt:new Date().toISOString()})}catch{}
  }
  function clear(){clearTimeout(timer);delay=next=0}
  function stop(){summary='已停止';clear();if(task){stopping=true;task.kill()}}
  function makeRunId(){
    const d=new Date(),p=n=>String(n).padStart(2,'0')
    return `run_${d.getFullYear()}${p(d.getMonth()+1)}${p(d.getDate())}_${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}_${Math.random().toString(36).slice(2,6)}`
  }
  function finalizeRun(runId,status){
    if(!runId)return
    try{
      const row=db.db.prepare('SELECT status,stats_json FROM runs WHERE run_id=?').get(runId)
      if(!row||row.status!=='running')return
      const obs=Number(db.db.prepare('SELECT COUNT(*) c FROM observations WHERE run_id=?').get(runId)?.c)||0
      const created=Number(db.db.prepare("SELECT COUNT(*) c FROM run_leads WHERE run_id=? AND change_type='created'").get(runId)?.c)||0
      const linked=Number(db.db.prepare('SELECT COUNT(*) c FROM run_leads WHERE run_id=?').get(runId)?.c)||0
      let prev={}
      try{prev=JSON.parse(row.stats_json||'{}')}catch{}
      const stats={...prev,scraped:prev.scraped??obs,unique:prev.unique??obs,created:prev.created??created,seen:prev.seen??Math.max(0,linked-created),
        errors:(Array.isArray(prev.errors)&&prev.errors.length)?prev.errors:(status==='stopped'?['用户已停止']:['进程异常退出'])}
      db.db.prepare('UPDATE runs SET finished_at=?,status=?,stats_json=? WHERE run_id=? AND status=?')
        .run(new Date().toISOString(),status,JSON.stringify(stats),runId,'running')
    }catch{}
  }
  function waitChildExit(child,ms=5000){
    if(!child||child.exitCode!==null)return Promise.resolve()
    return new Promise(resolve=>{
      let done=false
      const fin=()=>{if(done)return;done=true;clearTimeout(t);resolve()}
      const t=setTimeout(fin,ms)
      child.once('close',fin)
    })
  }
  const contact=setupPhones(api,db,config,()=>task||next)
  const read=async()=> {
    const history=contact.history()
    const map=new Map(db.db.prepare('SELECT * FROM follow').all().map(r=>[r.id,r]))
    return (await db.listLeads()).map(r=>({...r,contact:history.get(r.leadId),stage:'未联系',memo:'',...map.get(r.leadId)}))
  }
  const allRuns=()=>db.listRuns(0)
  const runSummary=r=>({runId:r.runId,source:r.source,status:r.status,startedAt:r.startedAt,finishedAt:r.finishedAt,province:r.province,city:r.city,mode:r.mode,
    created:Number(r.stats?.created)||0,scraped:Number(r.stats?.scraped)||0,unique:Number(r.stats?.unique)||0,seen:Number(r.stats?.seen)||0})
  const resolveRun=async(runId)=>{
    const target=await db.getRun(runId)
    if(!target)throw Object.assign(Error('未找到对应的检索轮次'),{statusCode:404})
    if(target.mode==='baseline')throw Object.assign(Error('基线轮次不参与新增数据比对'),{statusCode:400})
    return target
  }
  const pickNewRun=(runs)=>{
    const newRuns=runs.filter(r=>r.mode!=='baseline')
    const createdOf=r=>Number(r.stats?.created??r.created)||0
    const succeeded=newRuns.filter(r=>r.status==='finished'||r.status==='partial')
    return succeeded.find(r=>createdOf(r)>0)||succeeded[0]||newRuns.find(r=>createdOf(r)>0)||newRuns[0]||null
  }
  // 默认新增轮次：本次应用会话内刚跑完的轮次优先（含 0 新增，不退回上一轮）；冷启动才回退到最近有新增的成功轮次
  const defaultNewRun=async()=>{
    if(justFinishedRunId){
      const r=await db.getRun(justFinishedRunId)
      if(r&&r.mode!=='baseline')return r
    }
    return pickNewRun(await allRuns())
  }
  api.post('/list',async()=>{
    const rawRuns=await allRuns()
    const runs=rawRuns.map(runSummary)
    const defaultRun=await defaultNewRun()
    const latestRun=defaultRun?runSummary(defaultRun):null
    const newIds=latestRun?(await db.listRunNewLeads(latestRun.runId)).map(r=>r.leadId):[]
    return {rows:await read(),runs,latestRun,newIds}
  })
  api.post('/newdata',async({body:b})=>{
    const target=b?.runId?await resolveRun(b.runId):await defaultNewRun()
    const created=target?await db.listRunNewLeads(target.runId):[]
    const ids=new Set(created.map(r=>r.leadId))
    const rows=ids.size?(await read()).filter(r=>ids.has(r.leadId)):[]
    return {run:target?runSummary(target):null,rows,count:rows.length}
  })
  api.post('/status',async()=>({busy:!!task,log,next,dir,summary,place}))
  let addQueue=Promise.resolve()
  api.post('/addlead',async({body:b})=>{
    const invalid=message=>{throw Object.assign(Error(message),{statusCode:400})}
    if(!b||typeof b!=='object'||Array.isArray(b))invalid('请填写酒店信息')
    const limits={name:120,province:40,city:40,address:300,phone:200,notes:2000}
    const data={}
    for(const [key,max] of Object.entries(limits)){
      if(b[key]!=null&&typeof b[key]!=='string')invalid('字段格式错误：'+key)
      data[key]=cleanText(b[key]||'')
      if(data[key].length>max)invalid('字段过长：'+key)
    }
    data.city=normalizeCity(data.city);data.province=normalizeProvince(data.province)
    if(!data.name||!normalizeNameKey(data.name,data.city))invalid('请填写有效的酒店名称')
    if(!data.city)invalid('请填写城市')
    const numbers=data.phone.split(/[，,、;；\n]+/).map(x=>x.trim()).filter(Boolean)
    if(numbers.some(n=>!/^\+?[\d ()-]+$/.test(n)||phonesFrom(n).length!==1||n.replace(/^(?:\+86|0086)/,'').replace(/\D/g,'')!==phonesFrom(n)[0].replace(/\D/g,'')))invalid('电话格式有误，请填写手机或含区号的座机，多号码用逗号分隔')
    const write=async()=>{
      db.db.exec('BEGIN IMMEDIATE')
      try{
        const existing=await db.findLeadByKeys(dedupeKeys(data.name,data.city,data.province))
        if(existing){db.db.exec('COMMIT');return {created:false,leadId:existing.leadId,name:existing.name}}
        const result=await ingestObservation(db,{...data,phones:phonesFrom(data.phone),source:'manual',openingStatus:'unknown'})
        db.db.exec('COMMIT')
        return {created:true,leadId:result.lead.leadId,name:result.lead.name}
      }catch(e){db.db.exec('ROLLBACK');throw e}
    }
    const pending=addQueue.then(write)
    addQueue=pending.catch(()=>{})
    return pending
  })
  api.post('/settings',async({body:b})=>{
    const c=config()
    if(b.save){
      if(task||next||contact.busy()) throw Error('请先停止任务再修改配置')
      if(typeof b.queue==='string')c.queue=b.queue.trim()
      if(c.queue)buildCityQueue({rotateCities:c.queue})
      for(const [key,domain] of [['fliggyUrl','fliggy.com'],['dianpingUrl','dianping.com']])if(b[key]){
        const u=new URL(String(b[key]).replace(/\{city\}/g,'1'));if(u.protocol!=='https:'||u.username||u.password||!(u.hostname===domain||u.hostname.endsWith('.'+domain)))throw Error('请填写官方 HTTPS 列表网址')
      }
      for(const k of ['defaultProvince','defaultCity','amapKey','baiduAk','fliggyUrl','dianpingUrl','bossQuery']){
        if(typeof b[k]==='string' && (!k.endsWith('Key')&&k!=='baiduAk'||b[k])) c[k]=b[k].trim()
      }
      fs.writeFileSync(file,JSON.stringify(c,null,2))
    }
    return {queue:c.queue||'',defaultProvince:c.defaultProvince,defaultCity:c.defaultCity,bossQuery:c.bossQuery||'酒店',fliggyUrl:c.fliggyUrl||'',dianpingUrl:c.dianpingUrl||'',hasKey:!!c.amapKey,hasAk:!!c.baiduAk,hasBossCookie:!!c.bossCookie,hasFliggyCookie:!!c.fliggyCookie,hasDianpingCookie:!!c.dianpingCookie,hasCtripCookie:!!c.ctripCookie}
  })
  api.post('/save',async({body:b})=>{
    db.db.prepare('INSERT OR REPLACE INTO follow VALUES(?,?,?)').run(b.leadId,b.stage,b.memo)
    return true
  })
  api.post('/export',async({body:b})=>{
    let rows,stem,target=null
    if(b.kind==='new'){
      target=b.runId?await resolveRun(b.runId):await defaultNewRun()
      const selected=Array.isArray(b.ids)?b.ids:[]
      const ids=new Set(selected.length?selected:(target?(await db.listRunNewLeads(target.runId)).map(r=>r.leadId):[]))
      rows=ids.size?(await read()).filter(r=>ids.has(r.leadId)):[]
      if(!rows.length)throw Error('当前轮次没有可导出的新增数据')
      stem='新增数据_'+(target?.runId||'最近')+'_'+Date.now()
    }else{
      const ids=new Set(b.ids||[]),rowsAll=await read()
      rows=rowsAll.filter(r=>ids.has(r.leadId))
      if(!rows.length) throw Error('请先选择线索')
      stem='栖见酒店线索_'+Date.now()
    }
    const out=await ui.folder()
    if(!out)return false
    const result=exportLeads(rows.map(r=>({...r,notes:[r.stage,r.memo,r.notes].filter(Boolean).join(' · ')})),out,stem,b.kind==='new'&&target?{runId:target.runId}:{})
    ui.show(result.xlsxPath)
    return rows.length
  })
  api.post('/stop',async()=>{
    const child=task
    stop()
    await waitChildExit(child,5000)
    return true
  })
  api.post('/open',async()=>{ui.open(dir);return true})
  api.post('/site',async({body:b})=>{
    const url=new Map([['boss','https://www.zhipin.com/'],['fliggy','https://www.fliggy.com/jiudian/'],['dianping','https://www.dianping.com/'],['ctrip','https://www.ctrip.com/'],['amapkey','https://console.amap.com/dev/key/app']]).get(b.source)
    if(!url)throw Error('请选择平台')
    await ui.site(url)
    return true
  })
  api.post('/testamap',async({body:b})=>{
    const c=config()
    const key=(b&&typeof b.key==='string'&&b.key.trim())||c.amapKey||process.env.AMAP_KEY||''
    return verifyAmapKey({key, city:c.defaultCity||'', province:c.defaultProvince||''})
  })
  api.post('/loginstart',async({body:b})=>{
    if(task||next||contact.busy())throw Error('请先停止当前任务')
    if(login)throw Error('登录窗口已打开，请完成登录或关闭它')
    if(!['boss','fliggy','dianping','ctrip'].includes(b.source))throw Error('该来源无需登录')
    loginLog=''
    const cli=path.join(ROOT.endsWith('app.asar')?ROOT+'.unpacked':ROOT,'src/leads-cli.mjs')
    const city=String(b.city||config().defaultCity||'').trim()
    login=spawn(process.execPath,[cli,'login',b.source,'--data-dir',dir,...(city?['--city',city]:[])],{cwd:dir,stdio:['pipe','pipe','pipe'],env:{...process.env,ELECTRON_RUN_AS_NODE:'1',QJ_APP_VERSION:appVersion,LEADS_NO_DIALOG:'1',QJ_DESKTOP:'1',NODE_USE_ENV_PROXY:'1',NO_PROXY:NO_PROXY_LIST,no_proxy:NO_PROXY_LIST,QJ_CONFIG:file,DATABASE_URL:''}})
    const append=x=>{loginLog=(loginLog+x).slice(-4000)}
    for(const stream of [login.stdout,login.stderr])stream.setEncoding('utf8').on('data',append)
    login.on('error',e=>append(e.message))
    login.on('close',()=>{login=null})
    return true
  })
  api.post('/logindone',async()=>{
    const child=login
    if(!child)throw Error('没有进行中的登录，请先重新点「打开官网登录」')
    try{child.stdin.write('\n')}catch{}
    await new Promise((resolve,reject)=>{
      const t=setTimeout(()=>{
        try{child.kill()}catch{}
        if(login===child)login=null
        reject(Error('等待登录结果超时，登录窗口已关闭，请重新点「打开官网登录」'))
      },45000)
      child.once('close',code=>{clearTimeout(t);code===0?resolve():reject(Error(loginLog.trim().split(/\r?\n/).filter(Boolean).slice(-1)[0]||'登录未完成'))})
      child.once('error',e=>{clearTimeout(t);reject(e)})
    })
    return {ok:true,message:loginLog.trim().split(/\r?\n/).filter(Boolean).slice(-1)[0]||'登录态已保存'}
  })
  api.post('/start',async({body:b})=>{
    if(task||next||contact.busy())throw Error('请先停止当前任务')
    const s=b.source
    if(!['import','sample','amap','news','osm','ctrip','boss','fliggy','dianping'].includes(s))throw Error('未知来源')
    const local=['import','sample'].includes(s)
    const args=['collect','--data-dir',dir,'--source',local?'import':s]
    let cities=[null],index=0
    if(local){
      const input=s==='sample'?path.join(ROOT,'示例数据','线索示例.csv'):await ui.pick()
      if(!input)return false
      if(input.includes(','))throw Error('文件路径请勿含英文逗号')
      args.push('--file',input)
    }else{
      if(b.rotate&&!b.queue?.trim())throw Error('请填写城市列表')
      cities=buildCityQueue({rotateCities:b.rotate?b.queue:b.province+':'+b.city})
      if(!cities.length)throw Error('请设置至少 1 个城市')
      if(['fliggy','dianping'].includes(s)){
        const url=config()[s+'Url']||''
        if(cities.length>1&&!url.includes('{city}')){
          if(s==='fliggy')throw Error('多城市轮换需要先在采集页填写含 {city} 的飞猪列表网址')
          if(url)throw Error('多城市轮换的大众点评网址需要包含 {city}')
          const bad=cities.find(city=>!buildDianpingCityUrl(city.city))
          if(bad)throw Error('大众点评无法自动生成「'+bad.city+'」的城市页网址，请在采集页填写列表网址')
        }
        // 飞猪没填网址时用默认酒店频道，用户不用手工复制链接
        if(s==='fliggy'&&!url&&cities.length<=1)args.push('--fliggy-url',FLIGGY_DEFAULT_URL)
      }
      if(s==='amap'&&!config().amapKey&&!process.env.AMAP_KEY)throw Error('请先配置高德 Key')
      // 续爬：接上次跑到一半的城市队列位置（队列一致时），而不是每次都从第 1 个城市开始
      index=await loadCityIndex(cities)
    }
    if(task||next||contact.busy())throw Error('已有任务运行中')
    // 所有渠道不设运行时长/条数上限，一直跑到本轮自然结束；面板传入的 ctripTimeout/maxHotels 不再生效
    delay=!local&&[30,60,120,360].includes(b.minutes)?b.minutes*60000:0
    function run(attempt=0){
      next=0;stopping=false
      const city=cities[index]
      const scope=city?['--province',city.province,'--city',city.city]:[]
      const runId=makeRunId()
      place=city?(index+1)+' / '+cities.length+' · '+city.province+' '+city.city:'本地导入'
      summary=attempt?'网络异常，正在重试一次':'运行中'
      log='开始任务 · '+new Date().toLocaleString()+'\n'
      task=spawn(process.execPath,[path.join(ROOT.endsWith('app.asar')?ROOT+'.unpacked':ROOT,'src/leads-cli.mjs'),...args,...scope,'--run-id',runId],{cwd:dir,windowsHide:true,stdio:['ignore','pipe','pipe'],env:{...process.env,ELECTRON_RUN_AS_NODE:'1',QJ_APP_VERSION:appVersion,LEADS_NO_DIALOG:'1',QJ_DESKTOP:'1',NODE_USE_ENV_PROXY:'1',NO_PROXY:NO_PROXY_LIST,no_proxy:NO_PROXY_LIST,QJ_CONFIG:file,DATABASE_URL:''}})
      const append=x=>{log=(log+x).slice(-16000).replace(/([?&](?:key|ak|token|cookie)=)[^&\s]+/gi,'$1***')}
      for(const stream of [task.stdout,task.stderr])stream.setEncoding('utf8').on('data',append)
      task.on('error',e=>append(e.message))
      task.on('close',code=>{
        task=null
        if(stopping){finalizeRun(runId,'stopped');justFinishedRunId=runId;summary='已停止';append('\n'+summary);return}
        let result
        try{result=JSON.parse(log.split(/\r?\n/).findLast(x=>x.startsWith('QJ_RESULT ')).slice(10))}catch{}
        log=log.replace(/^QJ_RESULT .*$/gm,'')
        if(!result)finalizeRun(runId,'failed')
        justFinishedRunId=runId
        const failed=code!==0||!result||result.status==='failed'
        const err=result?.error||''
        const retry=failed&&!attempt&&!local&&/timeout|timed out|fetch failed|ECONNRESET|HTTP 50[234]/i.test(err)
        summary=failed?'采集失败，'+(err||'请检查日志与配置'):(result.status==='partial'?'部分失败，':'完成，')+'观察 '+result.count+' 条，新增 '+result.created+' 条'
        let ms=0
        if(retry){ms=15000;summary+='，15 秒后重试一次'}
        else if(failed||result.status==='partial'){clear();summary+='。请检查来源后重新启动';saveCityIndex(cities,index)}
        else if(++index<cities.length){ms=delay||5000;saveCityIndex(cities,index)}
        else{index=0;ms=delay;saveCityIndex(cities,0)}
        if(ms){next=Date.now()+ms;timer=setTimeout(()=>run(retry?1:0),ms)}
        append('\n'+summary)
      })
    }
    run()
    return true
  })
  api.addHook('onClose',async()=>{
    const child=task
    stop()
    if(login)login.kill()
    await waitChildExit(child,3000)
    await db.close()
  })
  return api
}
