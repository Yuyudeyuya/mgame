'use strict';
// Native MC web backups + authenticated cloud copies. Local worlds remain authoritative and are never
// overwritten by restore. The old nickname-only CloudSave protocol is deliberately NOT used.
const MCBackup = (() => {
  const MiB = 1048576, MAX_RAW = 96*MiB, MAX_FILE = 48*MiB, MAGIC = 'MCJS-BACKUP', dims = ['','~nether','~end'];
  const typed = { Uint8Array, Uint8ClampedArray, Int8Array, Uint16Array, Int16Array, Uint32Array, Int32Array, Float32Array, Float64Array, DataView };
  const validKey = k => typeof k === 'string' && k.length <= 1000 && !['__proto__','constructor','prototype'].includes(k);
  const validWorld = id => typeof id === 'string' && /^w[a-zA-Z0-9_-]{1,96}$/.test(id);
  const pause = () => new Promise(r => setTimeout(r,0));
  const fail = msg => { throw new Error(msg); };
  function b64(bytes) { let s=''; for(let i=0;i<bytes.length;i+=32768)s+=String.fromCharCode(...bytes.subarray(i,i+32768)); return btoa(s); }
  function un64(s, cap=MAX_RAW) {
    if(typeof s!=='string'||s.length>Math.ceil(cap/3)*4+4||s.length%4||!/^[A-Za-z0-9+/]*={0,2}$/.test(s))fail('备份数据编码不正确');
    const v=atob(s),b=new Uint8Array(v.length);for(let i=0;i<v.length;i++)b[i]=v.charCodeAt(i);return b;
  }
  async function packValue(v, depth=0, seen=new Set()) {
    if(depth>64)fail('存档嵌套太深');
    if(v===null||typeof v==='string'||typeof v==='boolean'||Number.isFinite(v))return v;
    if(v===undefined)return ['u']; if(typeof v==='number')return ['n',String(v)];
    if(typeof v==='bigint')return ['b',String(v)];
    if(typeof v!=='object'||seen.has(v))fail('存档含无法备份的循环或类型');
    if(v instanceof Date)return ['d',v.toISOString()];
    if(v instanceof ArrayBuffer)return ['t','ArrayBuffer',b64(new Uint8Array(v))];
    if(ArrayBuffer.isView(v)){const k=v.constructor.name;if(!typed[k])fail('不支持的存档数组');return ['t',k,b64(new Uint8Array(v.buffer,v.byteOffset,v.byteLength))]}
    if(v instanceof Blob)return ['blob',v.type,b64(new Uint8Array(await v.arrayBuffer()))];
    seen.add(v);let out;
    if(Array.isArray(v)){out=['a'];for(const x of v)out.push(await packValue(x,depth+1,seen));}
    else if(v instanceof Map){out=['m'];for(const [k,x]of v)out.push([await packValue(k,depth+1,seen),await packValue(x,depth+1,seen)]);}
    else if(v instanceof Set){out=['s'];for(const x of v)out.push(await packValue(x,depth+1,seen));}
    else {out=['o'];for(const k of Object.keys(v)){if(!validKey(k))fail('存档字段无效');out.push([k,await packValue(v[k],depth+1,seen)]);}}
    seen.delete(v);return out;
  }
  function unpackValue(v,depth=0) {
    if(depth>64)fail('备份嵌套太深');
    if(v===null||typeof v==='string'||typeof v==='boolean'||Number.isFinite(v))return v;
    if(!Array.isArray(v)||v.length>1000000)fail('备份元数据无效');
    const k=v[0];
    if(k==='u'&&v.length===1)return undefined;
    if(k==='n'&&v.length===2&&['NaN','Infinity','-Infinity'].includes(v[1]))return Number(v[1]);
    if(k==='b'&&v.length===2&&typeof v[1]==='string'&&/^-?\d{1,128}$/.test(v[1]))return BigInt(v[1]);
    if(k==='d'&&v.length===2){const d=new Date(v[1]);if(!Number.isFinite(d.getTime()))fail('日期无效');return d}
    if(k==='t'&&v.length===3){const b=un64(v[2]);if(v[1]==='ArrayBuffer')return b.buffer;const C=typed[v[1]];if(!C)fail('未知数组类型');try{return new C(b.buffer)}catch(e){fail('数组长度不正确')}}
    if(k==='blob'&&v.length===3&&typeof v[1]==='string'&&v[1].length<100)return new Blob([un64(v[2])],{type:v[1]});
    if(k==='a')return v.slice(1).map(x=>unpackValue(x,depth+1));
    if(k==='s')return new Set(v.slice(1).map(x=>unpackValue(x,depth+1)));
    if(k==='m'){const m=new Map();for(const pair of v.slice(1)){if(!Array.isArray(pair)||pair.length!==2)fail('映射无效');m.set(unpackValue(pair[0],depth+1),unpackValue(pair[1],depth+1))}return m}
    if(k==='o'){const o={};for(const pair of v.slice(1)){if(!Array.isArray(pair)||pair.length!==2||!validKey(pair[0])||Object.prototype.hasOwnProperty.call(o,pair[0]))fail('对象字段无效');Object.defineProperty(o,pair[0],{value:unpackValue(pair[1],depth+1),enumerable:true,writable:true,configurable:true})}return o}
    fail('未知备份格式');
  }
  function chunkBytes(a){return a?b64(new Uint8Array(a.buffer,a.byteOffset,a.byteLength)):null}
  function rle(b,n) {if(!(b instanceof Uint16Array)||b.length%2||!b.length||b.length>n*2)fail('区块压缩数据无效');let sum=0;for(let i=1;i<b.length;i+=2){if(!b[i])fail('区块长度无效');sum+=b[i];if(sum>n)fail('区块长度无效')}if(sum!==n)fail('区块高度不一致')}
  function checkMeta(m){if(!m||typeof m!=='object'||!validWorld(m.id)||typeof m.name!=='string'||m.name.length>200||!['string','number'].includes(typeof m.seed)||![undefined,1,2].includes(m.gen))fail('世界元数据无效');if(m.mods!==undefined&&(!Array.isArray(m.mods)||m.mods.length>256||m.mods.some(x=>typeof x!=='string'||!/^[a-z0-9_]{1,32}$/.test(x))))fail('世界模组清单无效');}
  function readRow(key,base,dim,rec,rows){
    const parts=String(key).split(':');if(parts.length!==3||parts[0]!==base)fail('区块键无效');
    const x=Number(parts[1]),z=Number(parts[2]);if(!Number.isInteger(x)||!Number.isInteger(z)||x < -32768||x > 32767||z < -32768||z > 32767)fail('区块坐标无效');
    if(!rec||!(rec.b instanceof Uint16Array)||!(rec.m instanceof Uint16Array)||rec.w&&!(rec.w instanceof Uint32Array))fail('区块存档异常');
    rows.push([dim,x,z,rec]);
  }
  async function snapshot(id){
    if(!validWorld(id))fail('请先选择自己的本地世界');
    const rows=[];let meta=null,bytes=0;
    const count=rec=>{bytes+=rec.b.byteLength+rec.m.byteLength+(rec.w?.byteLength||0);if(bytes>MAX_RAW)fail('世界较大，超过当前安全备份上限')};
    if(DB.backend==='idb'){
      const db=await DB.wait();
      await new Promise((ok,no)=>{
        const t=db.transaction(['worlds','chunks'],'readonly'), worlds=t.objectStore('worlds'), chunks=t.objectStore('chunks');
        const r=worlds.get(id);r.onsuccess=()=>{meta=r.result};
        let problem=null;
        dims.forEach((suffix,dim)=>{
          const base=id+suffix, q=chunks.openCursor(IDBKeyRange.bound(base+':',base+':\uffff'));
          q.onsuccess=()=>{const c=q.result;if(!c)return;try{count(c.value);readRow(c.key,base,dim,c.value,rows);c.continue()}catch(e){problem=e;try{t.abort()}catch(x){}}};
        });
        t.oncomplete=ok;t.onabort=()=>no(problem||t.error||new Error('读取快照失败'));t.onerror=()=>no(t.error||new Error('读取快照失败'));
      });
    }else{
      meta=await DB.getWorld(id);
      for(let d=0;d<dims.length;d++){const base=id+dims[d];for(const k of await DB.chunkKeys(base)){const x=Math.floor(k/65536)-32768,z=k%65536-32768,rec=await DB.getChunk(base,x,z);if(!rec)fail('读取区块失败');count(rec);rows.push([d,x,z,rec]);}}
    }
    checkMeta(meta);if(rows.length>20000)fail('区块太多，请先保留本地存档');
    return {meta,rows};
  }
  async function make(id){
    const snap=await snapshot(id),meta={...snap.meta};delete meta.cloud;delete meta.cloudV2;
    const rows=[];for(const [d,x,z,r] of snap.rows){rows.push([d,x,z,chunkBytes(r.b),chunkBytes(r.m),chunkBytes(r.w)]);if(rows.length%32===0)await pause()}
    const body=JSON.stringify({magic:MAGIC,version:1,endian:'LE',meta:await packValue(meta),chunks:rows});
    const raw=new TextEncoder().encode(body);if(raw.byteLength>MAX_RAW)fail('备份体积超过当前安全上限');
    if(typeof CompressionStream==='undefined')fail('当前浏览器不支持备份压缩，请升级浏览器');
    const b=new Uint8Array(await new Response(new Blob([raw]).stream().pipeThrough(new CompressionStream('gzip'))).arrayBuffer());
    if(b.byteLength>MAX_FILE)fail('备份文件过大');return {bytes:b,meta:snap.meta,chunks:rows.length};
  }
  async function decode(bytes){
    if(bytes.byteLength<3||bytes.byteLength>MAX_FILE||bytes[0]!==31||bytes[1]!==139)fail('不是有效的网页版存档备份文件');
    const reader=new Blob([bytes]).stream().pipeThrough(new DecompressionStream('gzip')).getReader();let parts=[],n=0;
    try{while(true){const q=await reader.read();if(q.done)break;n+=q.value.length;if(n>MAX_RAW){await reader.cancel();fail('备份解压超过安全上限')}parts.push(q.value)}}finally{reader.releaseLock()}
    const raw=new Uint8Array(n);let at=0;for(const p of parts){raw.set(p,at);at+=p.length}parts=[];
    let data;try{data=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(raw))}catch(e){fail('备份文件已损坏')}
    if(!data||data.magic!==MAGIC||data.version!==1||data.endian!=='LE'||!Array.isArray(data.chunks)||data.chunks.length>20000)fail('网页版备份格式不支持');
    const meta=unpackValue(data.meta);checkMeta(meta);delete meta.cloud;delete meta.cloudV2;
    const nCells=(meta.gen>=2?384:256)*256,rows=[],seen=new Set();
    for(const v of data.chunks){
      if(!Array.isArray(v)||v.length!==6||!Number.isInteger(v[0])||v[0]<0||v[0]>2||!Number.isInteger(v[1])||!Number.isInteger(v[2])||v[1]<-32768||v[1]>32767||v[2]<-32768||v[2]>32767)fail('备份区块坐标无效');
      const k=v.slice(0,3).join(':');if(seen.has(k))fail('备份区块重复');seen.add(k);
      let b,m,w=null;try{b=new Uint16Array(un64(v[3],nCells*4).buffer);m=new Uint16Array(un64(v[4],nCells*4).buffer);if(v[5]!==null)w=new Uint32Array(un64(v[5],nCells*4).buffer)}catch(e){fail('备份区块数据损坏')}
      rle(b,nCells);rle(m,nCells);if(w&&[...w].some(i=>i>=nCells))fail('含水方块索引无效');
      rows.push([v[0],v[1],v[2],{b,m,...(w?{w}: {})}]);if(rows.length%64===0)await pause();
    }
    return {meta,rows};
  }
  async function restore(bytes, suffix='（备份恢复）', cloud=null){
    const s=await decode(bytes);const id='w'+crypto.randomUUID().replace(/-/g,'');
    const meta={...s.meta,id,name:String(s.meta.name).slice(0,120)+suffix,lastPlayed:Date.now()};
    if(cloud)meta.cloudV2=cloud;
    if(await DB.getWorld(id))fail('新世界ID冲突，请重试');
    if(DB.backend==='idb'){
      const db=await DB.wait();await new Promise((ok,no)=>{
        const tx=db.transaction(['worlds','chunks'],'readwrite'),w=tx.objectStore('worlds'),c=tx.objectStore('chunks');
        try{w.add(meta);for(const [d,x,z,r]of s.rows)c.add(r,id+dims[d]+':'+x+':'+z)}catch(e){try{tx.abort()}catch(x){};no(e)}
        tx.oncomplete=ok;tx.onerror=()=>no(tx.error||new Error('导入事务失败'));tx.onabort=()=>no(tx.error||new Error('导入已取消，原档不受影响'));
      });
    }else{
      try{for(const d of [0,1,2]){const rows=s.rows.filter(r=>r[0]===d).map(r=>r.slice(1));for(let i=0;i<rows.length;i+=64)await DB.putChunks(id+dims[d],rows.slice(i,i+64))}await DB.putWorld(meta)}
      catch(e){try{await DB.deleteWorld(id)}catch(x){}throw e}
    }
    return meta;
  }
  async function exportFile(id){
    const p=await make(id),blob=new Blob([p.bytes],{type:'application/octet-stream'}),url=URL.createObjectURL(blob),a=document.createElement('a');
    a.href=url;a.download=(p.meta.name.replace(/[\\/:*?"<>|]/g,'_').slice(0,80)||'MC')+'-'+new Date().toISOString().slice(0,10)+'.mcbackup';document.body.appendChild(a);a.click();a.remove();setTimeout(()=>URL.revokeObjectURL(url),30000);return p;
  }
  return {make,decode,restore,exportFile,MAX_FILE};
})();
const CloudV2 = (() => {
  const MAX=8*1048576,INTERVAL=10*60*1000;let account=null,busy=false,sessionT=0;const queued=new Set();
  const base=()=>gameServerUrl(window.NET_CONFIG?.rooms||window.NET_CONFIG?.p2p||'')+'/api/cloud/v2';
  async function request(route,opts={}){
    if(!gameServerUrl(window.NET_CONFIG?.rooms||window.NET_CONFIG?.p2p||''))throw new Error('云存档服务地址未配置');
    const r=await fetch(base()+route,{credentials:'include',...opts});return r;
  }
  async function json(route,opts={}){const r=await request(route,opts);const j=await r.json().catch(()=>({error:'云服务暂不可用'}));if(!r.ok){const e=new Error(j.error||'云存档请求失败');e.status=r.status;e.payload=j;throw e}return j}
  const body=x=>({method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(x)});
  async function available(){try{const j=await json('/health');return j.ok===true&&j.maxWorldBytes===MAX&&Number.isFinite(j.quota)}catch(e){return false}}
  async function session(){sessionT=Date.now();try{account=await json('/auth/session')}catch(e){account=null}return account}
  async function login(name,password,invite,register){account=await json(register?'/auth/register':'/auth/login',body({name,password,invite}));return account}
  async function logout(){try{await json('/auth/logout',body({}))}finally{account=null}}
  async function list(){return json('/worlds')}
  async function sha256(bytes){const b=new Uint8Array(await crypto.subtle.digest('SHA-256',bytes));return Array.from(b,x=>x.toString(16).padStart(2,'0')).join('')}
  async function save(id,auto=false,newCopy=false){
    if(busy)throw new Error('已有云存档任务，请稍后');
    if(!account)throw new Error('请先登录云存档');busy=true;
    try{
      const pack=await MCBackup.make(id);
      if(pack.bytes.length>MAX)throw new Error('单个云存档最多8 MiB，当前本地世界已保留；请导出完整备份');
      const prior=!newCopy&&pack.meta.cloudV2?.account?.toLowerCase()===account.name.toLowerCase()?pack.meta.cloudV2:null;
      const key=prior?.id||crypto.randomUUID().replace(/-/g,''),rev=prior?.rev||0,sha=await sha256(pack.bytes);
      const r=await json('/worlds/'+key,{method:'PUT',headers:{'Content-Type':'application/octet-stream','X-MC-Name':encodeURIComponent(pack.meta.name.slice(0,80)),'X-MC-Base':String(rev),'X-MC-Sha256':sha},body:pack.bytes});
      const link={id:key,rev:r.world.rev,account:account.name,auto:!!auto,at:Date.now(),played:pack.meta.lastPlayed};
      if(DB.backend==='idb')await DB.tx('worlds','readwrite',s=>{const q=s.get(id);q.onsuccess=()=>{if(q.result)s.put({...q.result,cloudV2:link})}});
      else{const current=await DB.getWorld(id);if(current){current.cloudV2=link;await DB.putWorld(current)}}
      if(typeof game!=='undefined'&&game.worldMeta?.id===id)game.worldMeta.cloudV2=link;
      return r;
    }finally{busy=false}
  }
  async function restore(entry,previous=false){
    if(busy)throw new Error('已有云存档任务，请稍后');
    if(!account)throw new Error('请先登录云存档');busy=true;
    try{
      const r=await request('/worlds/'+entry.id+(previous?'?previous=1':''));
      if(!r.ok){const j=await r.json().catch(()=>({}));throw new Error(j.error||'云存档下载失败')}
      if(Number(r.headers.get('Content-Length'))>MAX)throw new Error('云存档大小异常');
      const b=new Uint8Array(await r.arrayBuffer());if(b.length>MAX||await sha256(b)!==r.headers.get('X-MC-Sha256'))throw new Error('云存档校验失败，未导入');
      const link=previous?null:{id:entry.id,rev:Number(r.headers.get('X-MC-Revision')),account:account.name,auto:false,at:Date.now()};
      return await MCBackup.restore(b,previous?'（旧云端版本）':'（云端恢复）',link);
    }finally{busy=false}
  }
  function schedule(id){
    if(busy||queued.has(id))return;queued.add(id);
    setTimeout(async()=>{
      try{
        const m=await DB.getWorld(id),l=m?.cloudV2;
        if(!l?.auto||Date.now()-l.at<INTERVAL||l.played===m.lastPlayed)return;
        if(!account&&Date.now()-sessionT>60000)await session();
        if(l.account.toLowerCase()!==account?.name?.toLowerCase())return;
        await save(id,true);
        if(typeof game!=='undefined')game.ui?.message('云存档已更新','#55FF55');
      }catch(e){if(typeof game!=='undefined')game.ui?.message('云存档未更新：'+e.message+'（本地存档保留）','#FFAA55')}
      finally{queued.delete(id)}
    },1500);
  }
  const saveLocal=Game.prototype.saveWorld;
  Game.prototype.saveWorld=async function(...args){
    const id=this.worldMeta?.id;const out=await saveLocal.apply(this,args);
    if(id&&!this.p2pGuest&&!this.net&&/^w/.test(id))schedule(id);return out;
  };
  return {available,session,login,logout,list,save,restore,get account(){return account},get busy(){return busy}};
})();

let mcBackupOverlay=null;
function openMCBackupDialog(g,selected=null,onRefresh=()=>{}) {
  if(mcBackupOverlay)return; if(g?.p2pGuest||g?.net){g.ui.message('请在标题或单人世界列表使用备份。','#FFFF55');return}
  g.ui.hideInput();
  const overlay=mcBackupOverlay=document.createElement('div');overlay.setAttribute('role','dialog');overlay.setAttribute('aria-modal','true');
  overlay.style.cssText='position:fixed;inset:0;z-index:100000;display:grid;place-items:center;background:#000b;padding:max(12px,env(safe-area-inset-top)) max(12px,env(safe-area-inset-right)) max(12px,env(safe-area-inset-bottom)) max(12px,env(safe-area-inset-left));box-sizing:border-box;font:16px system-ui,sans-serif;touch-action:auto;user-select:auto;-webkit-user-select:auto';
  const pane=document.createElement('section');pane.style.cssText='width:min(100%,520px);max-height:90vh;max-height:90dvh;overflow:auto;background:#262923;color:#f2f2e8;border:2px solid #7d866e;padding:16px;box-sizing:border-box;touch-action:pan-y;user-select:text;-webkit-user-select:text';overlay.append(pane);
  for (const event of ['keydown','keyup','pointerdown','pointerup','mousedown','mouseup','touchstart','touchmove','touchend','wheel']) overlay.addEventListener(event,e=>e.stopPropagation());
  const item=(tag,text,parent=pane)=>{const el=document.createElement(tag);if(text!==undefined)el.textContent=text;parent.append(el);return el};
  const br=parent=>parent.append(document.createElement('br'));
  let controls=[],running=false;
  const styleControl=el=>{el.style.cssText='min-height:34px;font:16px system-ui,sans-serif;margin:4px 4px 4px 0;padding:5px;max-width:100%;box-sizing:border-box;color:#111';controls.push(el);return el};
  const button=(text,fn,parent=pane)=>{const b=styleControl(item('button',text,parent));b.type='button';b.onclick=fn;return b};
  const input=(type,placeholder,value='',parent=pane)=>{const a=styleControl(item('input',undefined,parent));a.type=type;a.placeholder=placeholder;a.value=value;a.autocomplete=type==='password'?'current-password':'off';return a};
  item('h2','MC 存档中心');const status=item('p','本机存档独立保存，云端同步和恢复不会覆盖原档。');status.style.color='#d2e9ad';
  const show=s=>{status.textContent=s};
  const close=()=>{if(running)return;overlay.remove();mcBackupOverlay=null;onRefresh()};button('关闭',close);
  const task=async(fn)=>{if(running)return;running=true;controls.forEach(x=>x.disabled=true);try{await fn()}catch(e){show(e.message||String(e))}finally{running=false;controls.forEach(x=>x.disabled=false)}};
  item('h3','本地备份');
  const select=styleControl(item('select'));const fillLocal=async()=>{select.replaceChildren();const a=(await DB.listWorlds()).filter(w=>w.id.startsWith('w'));for(const w of a){const o=item('option',w.name,select);o.value=w.id;if(w.id===selected?.id)o.selected=true}if(!a.length)item('option','暂无本地世界',select).value='';};
  button('导出网页版存档',()=>task(async()=>{if(!select.value)throw new Error('请选择本地世界');show('正在打包全部修改区块及玩家数据…');const p=await MCBackup.exportFile(select.value);show('已生成 .mcbackup，含 '+p.chunks+' 个已保存区块；模组需在另一设备另行安装。')}));
  const file=styleControl(item('input'));file.type='file';file.accept='.mcbackup,application/octet-stream';button('导入为新世界',()=>task(async()=>{const f=file.files[0];if(!f)throw new Error('请选择 .mcbackup 文件');if(f.size>MCBackup.MAX_FILE)throw new Error('备份文件过大');const m=await MCBackup.restore(new Uint8Array(await f.arrayBuffer()));selected=m;await fillLocal();show('已恢复为新世界：'+m.name+'，没有覆盖原存档。')}));
  item('p','原生备份包含三个维度、玩家、修改区块及模组清单，不包含密码或模组脚本。不是原版Java存档。');
  item('h3','云存档（自己的服务器）');const authBox=item('div');const cloudBox=item('div');
  const renderCloud=async()=>{
    authBox.replaceChildren();cloudBox.replaceChildren();
    if(!CloudV2.account){
      const n=input('text','玩家名称',typeof Account!=='undefined'?Account.name:'',authBox);n.maxLength=16;
      const pw=input('password','云存档密码（至少8字符）','',authBox);pw.maxLength=128;
      const invite=input('password','首次注册邀请码','',authBox);invite.autocomplete='off';
      button('登录',()=>task(async()=>{await CloudV2.login(n.value,pw.value,'',false);pw.value='';invite.value='';show('登录成功');await renderCloud()}),authBox);
      button('首次注册',()=>task(async()=>{await CloudV2.login(n.value,pw.value,invite.value,true);pw.value='';invite.value='';show('注册成功');await renderCloud()}),authBox);
      item('p','在另一设备使用相同名称与密码，即可取得该云账号下的存档。',authBox);
      return;
    }
    item('p','已登录：'+CloudV2.account.name,authBox);button('退出登录',()=>task(async()=>{await CloudV2.logout();show('已退出，所有本地存档保留。');await renderCloud()}),authBox);
    const auto=item('input',undefined,cloudBox);auto.type='checkbox';controls.push(auto);const label=item('label',' 首次上传后自动低频备份（约10分钟以上）',cloudBox);label.prepend(auto);br(cloudBox);
    button('上传所选本地世界',()=>task(async()=>{if(!select.value)throw new Error('请选择世界');show('正在打包、校验并上传…');const r=await CloudV2.save(select.value,auto.checked);show('已保存云端版本 '+r.world.rev+'；本地档仍在。');await renderCloud()}),cloudBox);
    button('另存为新的云副本',()=>task(async()=>{if(!select.value)throw new Error('请选择世界');const r=await CloudV2.save(select.value,false,true);show('已另存新的云副本，未覆盖旧副本。');await renderCloud()}),cloudBox);
    try{const list=await CloudV2.list();item('p','使用 '+(list.used/1048576).toFixed(2)+' / '+(list.quota/1048576).toFixed(0)+' MiB；单档上限8 MiB，保留一个旧版本。',cloudBox);
      for(const w of list.worlds){const row=item('div',w.name+' · v'+w.rev+' · '+(w.bytes/1048576).toFixed(2)+' MiB',cloudBox);button('恢复为新本地世界',()=>task(async()=>{const m=await CloudV2.restore(w,false);selected=m;await fillLocal();show('已恢复为 '+m.name+'，原世界保留。')}),row);if(w.previous)button('恢复上一个版本',()=>task(async()=>{const m=await CloudV2.restore(w,true);selected=m;await fillLocal();show('已恢复上个云版本为新世界。')}),row)}
      if(!list.worlds.length)item('p','还没有云端存档，选择本地世界后上传即可。',cloudBox);
    }catch(e){show('云存档列表暂不可用：'+e.message+'；本地导出不受影响')}
  };
  document.body.append(overlay);task(async()=>{await fillLocal();if(!await CloudV2.available()){item('p','云存档服务尚未启用。你仍可在上方导出或导入完整本地备份。',authBox);return}await CloudV2.session();await renderCloud()});
}
(() => {
  const title=TitleScreen.prototype.layout;
  TitleScreen.prototype.layout=function(){title.call(this);const u=this.game.ui;this.widgets.push({x:Math.max(4,u.w-103),y:u.safe?u.safe().t+6:6,w:97,h:20,label:'云存档 / 备份',onClick:()=>openMCBackupDialog(this.game)})};
  const world=WorldListScreen.prototype.layout;
  WorldListScreen.prototype.layout=function(){world.call(this);if(this.hostMode)return;const u=this.game.ui,cx=u.w/2;this.widgets.push({x:cx+103,y:22,w:53,h:20,label:'存档备份',onClick:()=>openMCBackupDialog(this.game,this.shown()[this.sel],()=>{DB.listWorlds().then(w=>{this.worlds=w;this.layout()}).catch(()=>{})})})};
  const edit=EditWorldScreen.prototype.layout;
  EditWorldScreen.prototype.layout=function(){edit.call(this);const b=this.widgets.find(x=>x.label==='进行备份');if(b){b.label='导出网页版存档';b.enabled=true;b.tip=['只读导出完整网页世界，不需要登录'];b.onClick=()=>openMCBackupDialog(this.game,this.world)}};
})();
