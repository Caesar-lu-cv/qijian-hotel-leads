import {phonesFrom,extractPhones} from '../src/leads/normalize.mjs'
import {amapContact,baiduContact} from '../src/leads/enrich.mjs'
import fs from 'node:fs'
const directory=JSON.parse(fs.readFileSync(new URL('../config/hotel-directory.json',import.meta.url),'utf8'))

export function setupPhones(api,db,config,locked){
 const q=sql=>db.db.prepare(sql)
 db.db.exec('CREATE TABLE IF NOT EXISTS contact_log (lead_id TEXT PRIMARY KEY, origin TEXT, url TEXT, updated TEXT)')
 const raw=q('SELECT source,source_url,name,raw_json FROM observations WHERE lead_id=?')
 const get=q('SELECT * FROM leads WHERE lead_id=?')
 const update=q('UPDATE leads SET phones_json=?,source_urls_json=? WHERE lead_id=? AND phones_json=?')
 const record=q('INSERT OR REPLACE INTO contact_log VALUES(?,?,?,?)')
 function save(row,numbers,origin,url){
   const links=JSON.parse(row.source_urls_json)
   if(url&&!links.includes(url))links.push(url)
   db.db.exec('BEGIN IMMEDIATE')
   try{
    const ok=update.run(JSON.stringify(numbers),JSON.stringify(links),row.lead_id,row.phones_json).changes
    if(ok)record.run(row.lead_id,origin,url||'',new Date().toISOString())
    db.db.exec('COMMIT')
    return ok
   }catch(e){db.db.exec('ROLLBACK');throw e}
 }
 let working=false
 api.post('/phones',async({body:b})=>{
   if(locked()||working)throw Error('请等待当前任务结束')
   const ids=[...new Set(b.ids)]
   const online=b.online===true
   const cfg=config()
   if(online&&ids.length>20)throw Error('地图查询每次最多 20 家，请先勾选酒店')
   if(online&&!cfg.amapKey&&!cfg.baiduAk)throw Error('请先在系统设置保存高德或百度地图密钥')
   let restored=0,official=0,maps=0,missing=0,errors=0
   working=true
   try{
    for(const id of ids){
     const row=get.get(id)
     if(!row||JSON.parse(row.phones_json).length)continue
     const observations=raw.all(id).filter(o=>o.name===row.name)
     const ref=directory.find(x=>x.name===row.name&&observations.some(o=>o.source==='osm'&&o.source_url===x.osm))
     if(ref){official+=save(row,[ref.phone],'酒店官网 · '+ref.date,ref.url);continue}
     const candidates=new Map()
     for(const obs of observations){
       let x
       try{x=JSON.parse(obs.raw_json)}catch{continue}
       const t=obs.source==='osm'?x?.tags:x
       if(!t)continue
       for(const phone of extractPhones(t.phone,t.phones,t.tel,t.telephone,t['contact:phone'],t.mobile,t['contact:mobile'],t['phone:CN'],t['电话'],t['联系电话']))candidates.set(phone,obs)
     }
     if(candidates.size===1){
       const [number,obs]=[...candidates][0]
       restored+=save(row,[number],'原始记录 · '+obs.source,obs.source_url);continue
     }
     if(online&&row.city&&row.name.length>=5&&candidates.size===0){
       let found=false
       for(const [lookup,key,label] of [[amapContact,cfg.amapKey,'高德地图'],[baiduContact,cfg.baiduAk,'百度地图']]){
         if(!key)continue
         try{
           await new Promise(resolve=>setTimeout(resolve,450))
           const hit=await lookup({name:row.name,city:row.city},{key,strict:true,timeoutMs:6000})
           if(hit.phones.length){maps+=save(row,hit.phones,label,hit.url);found=true;break}
         }catch{errors++}
       }
       if(found)continue
     }
     missing++
    }
    return {restored,official,maps,missing,errors}
   }finally{working=false}
 })
 api.post('/manual',async({body:b})=>{
   if(locked()||working)throw Error('请等待当前任务结束')
   const row=get.get(b.id)
   const numbers=phonesFrom(b.phone)
   if(!row||numbers.length!==1)throw Error('请填写一个手机号或含区号的座机')
   return save(row,numbers,'人工核对','')
 })
 return {busy:()=>working,history:()=>new Map(q('SELECT * FROM contact_log').all().map(x=>[x.lead_id,x]))}
}
