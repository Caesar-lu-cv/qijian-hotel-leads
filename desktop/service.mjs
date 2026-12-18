import {setupPhones} from './phones.mjs'
import {buildCityQueue} from '../src/leads/rotation.mjs'
import Fastify from 'fastify'
import {createStore} from '../src/leads/store.mjs'
import {exportLeads} from '../src/leads/export.mjs'
import {spawn} from 'node:child_process'
import path from 'node:path'
import fs from 'node:fs'
import {ROOT} from '../src/leads/config.mjs'

export async function service(dir,ui){
  process.env.DATABASE_URL=''
  fs.mkdirSync(dir,{recursive:true})
  const db=await createStore({dataDir:dir})
  const api=Fastify()
  db.db.exec("CREATE TABLE IF NOT EXISTS follow(id TEXT PRIMARY KEY, stage TEXT, memo TEXT)")
  const file=path.join(dir,'leads.json')
  const config=()=>fs.existsSync(file)?JSON.parse(fs.readFileSync(file,'utf8')):{defaultProvince:'河南',defaultCity:'郑州'}
  let summary='',place='',task,log='',timer,next=0,delay=0,stopping=false
  function clear(){clearTimeout(timer);delay=next=0}
  function stop(){summary='已停止';clear();if(task){stopping=true;task.kill()}}
  const contact=setupPhones(api,db,config,()=>task||next)
  const read=async()=> {
    const history=contact.history()
    const map=new Map(db.db.prepare('SELECT * FROM follow').all().map(r=>[r.id,r]))
    return (await db.listLeads()).map(r=>({...r,contact:history.get(r.leadId),stage:'未联系',memo:'',...map.get(r.leadId)}))
  }
  api.post('/list',async()=>({rows:await read(),runs:(await db.listRuns(12)).map(({source,status,startedAt,city,stats})=>({source,status,startedAt,city,created:stats.created}))}))
  api.post('/status',async()=>({busy:!!task,log,next,dir,summary,place}))
  api.post('/settings',async({body:b})=>{
    const c=config()
    if(b.save){
      if(task||next||contact.busy()) throw Error('请先停止任务再修改配置')
      if(typeof b.queue==='string')c.queue=b.queue.trim()
      if(c.queue)buildCityQueue({rotateCities:c.queue})
      for(const k of ['defaultProvince','defaultCity','amapKey','baiduAk']){
        if(typeof b[k]==='string' && (!k.endsWith('Key')&&k!=='baiduAk'||b[k])) c[k]=b[k].trim()
      }
      fs.writeFileSync(file,JSON.stringify(c,null,2))
    }
    return {queue:c.queue||'',defaultProvince:c.defaultProvince,defaultCity:c.defaultCity,hasKey:!!c.amapKey,hasAk:!!c.baiduAk}
  })
  api.post('/save',async({body:b})=>{
    db.db.prepare('INSERT OR REPLACE INTO follow VALUES(?,?,?)').run(b.leadId,b.stage,b.memo)
    return true
  })
  api.post('/export',async({body:b})=>{
    const ids=new Set(b.ids),rows=(await read()).filter(r=>ids.has(r.leadId))
    if(!rows.length) throw Error('请先选择线索')
    const out=await ui.folder()
    if(!out)return false
    const result=exportLeads(rows.map(r=>({...r,notes:[r.stage,r.memo,r.notes].filter(Boolean).join(' · ')})),out,'栖见酒店线索_'+Date.now())
    ui.show(result.xlsxPath)
    return rows.length
  })
  api.post('/stop',async()=>{stop();return true})
  api.post('/open',async()=>{ui.open(dir);return true})
  api.post('/start',async({body:b})=>{
    if(task||next||contact.busy())throw Error('请先停止当前任务')
    const s=b.source
    if(!['import','sample','news','osm'].includes(s))throw Error('未知来源')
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
      if(!cities.length||cities.length>50)throw Error('请设置 1 至 50 个城市')
    }
    if(task||next||contact.busy())throw Error('已有任务运行中')
    delay=!local&&[30,60,120,360].includes(b.minutes)?b.minutes*60000:0
    function run(attempt=0){
      next=0;stopping=false
      const city=cities[index]
      const scope=city?['--province',city.province,'--city',city.city]:[]
      place=city?(index+1)+' / '+cities.length+' · '+city.province+' '+city.city:'本地导入'
      summary=attempt?'网络异常，正在重试一次':'运行中'
      log='开始任务 · '+new Date().toLocaleString()+'\n'
      task=spawn(process.execPath,[path.join(ROOT.endsWith('app.asar')?ROOT+'.unpacked':ROOT,'src/leads-cli.mjs'),...args,...scope],{cwd:dir,windowsHide:true,stdio:['ignore','pipe','pipe'],env:{...process.env,ELECTRON_RUN_AS_NODE:'1',LEADS_NO_DIALOG:'1',QJ_DESKTOP:'1',QJ_CONFIG:file,DATABASE_URL:''}})
      const append=x=>{log=(log+x).slice(-16000).replace(/([?&](?:key|ak|token|cookie)=)[^&\s]+/gi,'$1***')}
      for(const stream of [task.stdout,task.stderr])stream.setEncoding('utf8').on('data',append)
      task.on('error',e=>append(e.message))
      task.on('close',code=>{
        task=null
        if(stopping){summary='已停止';return}
        let result
        try{result=JSON.parse(log.split(/\r?\n/).findLast(x=>x.startsWith('QJ_RESULT ')).slice(10))}catch{}
        log=log.replace(/^QJ_RESULT .*$/gm,'')
        const failed=code!==0||!result||result.status==='failed'
        const err=result?.error||''
        const retry=failed&&!attempt&&!local&&/timeout|timed out|fetch failed|ECONNRESET|HTTP 50[234]/i.test(err)
        summary=failed?'采集失败，'+(err||'请检查日志与配置'):(result.status==='partial'?'部分失败，':'完成，')+'观察 '+result.count+' 条，新增 '+result.created+' 条'
        let ms=0
        if(retry){ms=15000;summary+='，15 秒后重试一次'}
        else if(failed||result.status==='partial'){clear();summary+='。请检查来源后重新启动'}
        else if(++index<cities.length){ms=delay||5000}
        else if(delay){index=0;ms=delay}
        if(ms){next=Date.now()+ms;timer=setTimeout(()=>run(retry?1:0),ms)}
        append('\n'+summary)
      })
    }
    run()
    return true
  })
  api.addHook('onClose',async()=>{stop();await db.close()})
  return api
}
