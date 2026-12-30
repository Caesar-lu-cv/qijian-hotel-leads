import {app,BrowserWindow,ipcMain,dialog,shell} from 'electron'
import path from 'node:path'
import {service} from './service.mjs'
app.setName('栖见Hotel Leads')
if(!app.requestSingleInstanceLock())app.quit()
else app.whenReady().then(async()=>{
 const win=new BrowserWindow({width:1330,height:850,minWidth:1060,minHeight:700,autoHideMenuBar:true,backgroundColor:'#f5f6f8',webPreferences:{preload:path.join(import.meta.dirname,'preload.cjs'),contextIsolation:true,sandbox:true}})
 app.on('second-instance',()=>{win.restore();win.focus()})
 const pick=async(properties,filters)=>(await dialog.showOpenDialog(win,{properties,filters})).filePaths[0]
 const api=await service(path.join(app.getPath('userData'),'data'),{
  version:app.getVersion(),
  site:url=>shell.openExternal(url),pick:()=>pick(['openFile'],[{name:'酒店名单',extensions:['csv','json','jsonl']}]),
  folder:()=>pick(['openDirectory','createDirectory']),show:p=>shell.showItemInFolder(p),open:p=>shell.openPath(p)
 })
 win.webContents.setWindowOpenHandler(()=>({action:'deny'}))
 win.webContents.on('will-navigate',e=>e.preventDefault())
 ipcMain.handle('request',async(e,name,payload)=>{
  if(e.sender!==win.webContents||!(/^[a-z]+$/.test(name)))throw Error('无效请求')
  const r=await api.inject({method:'POST',url:'/'+name,payload})
  return r.json()
 })
 app.on('window-all-closed',async()=>{await api.close();app.quit()})
 await win.loadFile(path.join(import.meta.dirname,'index.html'))
}).catch(e=>{dialog.showErrorBox('启动失败',String(e));app.quit()})
