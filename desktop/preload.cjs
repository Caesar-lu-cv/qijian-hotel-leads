const {contextBridge,ipcRenderer}=require('electron')
contextBridge.exposeInMainWorld('hotel',{call:(name,data)=>ipcRenderer.invoke('request',name,data)})
