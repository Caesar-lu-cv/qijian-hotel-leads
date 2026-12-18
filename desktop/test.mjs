import {collectNews,newsItemsToObservations} from '../src/leads/sources/news.mjs'
import {buildCityQueue} from '../src/leads/rotation.mjs'
import {service} from './service.mjs'
import fs from 'node:fs'
import assert from 'node:assert/strict'
import {setTimeout as wait} from 'node:timers/promises'
const dir=fs.mkdtempSync(process.cwd()+'/test-temp-')
const ui={folder:()=>dir,show:p=>assert.ok(fs.statSync(p).size>500)}
let api=await service(dir,ui)
async function call(name,payload={}){
 const r=await api.inject({method:'POST',url:'/'+name,payload})
 assert.equal(r.statusCode,200,r.body)
 return r.json()
}
for(let i=0;i<2;i++){
 await call('start',{source:'sample'})
 for(let j=0;j<150&&(await call('status')).busy;j++)await wait(200)
 console.log((await call('status')).log.slice(-600))
 const {rows}=await call('list')
 assert.equal(rows.length,4)
 if(!i)await call('save',{leadId:rows[0].leadId,stage:'已联系',memo:'回访'})
}
await api.close()
api=await service(dir,ui)
const {rows}=await call('list')
assert.ok(rows.some(r=>r.memo==='回访'&&r.stage==='已联系'))
assert.equal(await call('export',{ids:rows.slice(0,2).map(r=>r.leadId)}),2)
await api.close()

assert.deepEqual(buildCityQueue({rotateCities:'河南:郑州，四川:成都，河南:郑州'}).map(r=>r.city),['郑州','成都'])
const now=new Date('2026-12-17')
const items=['郑州春山酒店正式开业','郑州酒店10间|新开业','郑州某商业中心开业','成都春山酒店正式开业','郑州11月新开业酒店81家'].map(title=>({title,pubDate:now.toUTCString()}))
items.push({title:items[0].title,pubDate:'2022-01-01'})
assert.equal(newsItemsToObservations(items,{city:'郑州',now}).length,1)
await assert.rejects(collectNews({fetchImpl:async()=>({ok:false,status:503})}),/全部失败/)
assert.equal((await collectNews({fetchImpl:async()=>({ok:true,text:async()=>'<rss><channel></channel></rss>'})})).length,0)
console.log('PASS',dir)
