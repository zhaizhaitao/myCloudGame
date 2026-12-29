const http=require("node:http"),fs=require("node:fs"),path=require("node:path"),os=require("node:os"),crypto=require("node:crypto")
const {handleCloudSave}=require('./tidal-cloud-save.cjs')
const nics=Object.values(os.networkInterfaces()).flat().filter(v=>v.family==="IPv4"&&!v.internal&&/^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(v.address))
const cloud=process.env.TIDAL_CLOUD==="1"
const ip=cloud?(process.env.TIDAL_BIND_ADDRESS||"0.0.0.0"):process.argv[2]||nics.at(-1)?.address||'127.0.0.1',port=Number(cloud?(process.env.PORT||8080):(process.argv[3]||8787))
const nic=nics.find(v=>v.address===ip)
if(!cloud&&!nic&&ip!=='127.0.0.1')throw Error('Use an address on the private LAN.')
const ipv4=s=>s.split('.').reduce((a,b)=>(a<<8)+Number(b),0)
const local=s=>s===ip||nic&&(ipv4(s)&ipv4(nic.netmask))===(ipv4(ip)&ipv4(nic.netmask))
const rooms=new Map(),idle=30000
// Only the world is durable. Sessions, tokens and the event ring are process-local.
const directory=path.resolve(process.env.TIDAL_WORLD_DIR||path.join(__dirname,'.tidal-worlds'))
fs.mkdirSync(directory,{recursive:true})
const worldFile=id=>path.join(directory,id+'.json')
function snapshot(r){
 const now=Date.now()
 return {version:1,id:r.id,seed:r.seed,duel:r.duel,time:r.time,ports:[...r.ports],
  units:[...r.units].filter(([,u])=>u.h>0||u.until>now),effects:r.effects}
}
const dbEnv=cloud&&process.env.TIDAL_DB_ENV
const collection='tidal_worlds'
function worldStore(req){
 if(!dbEnv)return null
 const config={env:dbEnv,timeout:3000}
 const raw=req.headers['x-cloudbase-context']
 if(raw&&!process.env.CLOUDBASE_APIKEY&&!process.env.TENCENTCLOUD_SECRETID){
  const bytes=Buffer.from(raw,'base64')
  const ctx=JSON.parse(raw.startsWith('{')?raw:bytes[0]===31?require('node:zlib').gunzipSync(bytes,{maxOutputLength:65536}):bytes)
  const c=ctx.credentials||ctx.credential||ctx.tmpSecret||ctx.tempCredentials||ctx
  const secretId=c.secretId||c.tmpSecretId||c.TmpSecretId
  const secretKey=c.secretKey||c.tmpSecretKey||c.TmpSecretKey
  const sessionToken=c.sessionToken||c.token||c.Token
  if(secretId&&secretKey&&sessionToken)Object.assign(config,{secretId,secretKey,sessionToken})
 }
 return require('@cloudbase/node-sdk').init(config).database().collection(collection)
}
async function readWorld(id,store){
 if(store){
  const result=await store.where({_id:id}).limit(1).get()
  if(!Array.isArray(result.data))throw Error('World read failed')
  return result.data.length?JSON.parse(result.data[0].payload):null
 }
 if(fs.existsSync(worldFile(id)))return JSON.parse(fs.readFileSync(worldFile(id),'utf8'))
 return null
}
async function saveWorld(r,store,create=false){
 const file=worldFile(r.id)
 const tmp=file+'.tmp'
 try{
  const payload=JSON.stringify(snapshot(r))
  if(store){
   if(create)await store.add({_id:r.id,payload})
   else await store.doc(r.id).set({payload})
   return
  }
  fs.writeFileSync(tmp,payload,{flush:true})
  fs.renameSync(tmp,file)
 }catch(err){
  rooms.delete(r.id)
  console.error('World save failed',r.id,err.code)
  throw err
 }
}
function openWorld(data){
 if(data.version!==1)throw Error('Unknown world version')
 const r={...data,people:new Map(),seq:0,events:[],units:new Map(data.units),ports:new Map(data.ports)}
 rooms.set(r.id,r)
 return r
}
function clean(){
 for(const [id,r] of rooms){
 for(const [key,p] of r.people)if(Date.now()-p.last>idle)r.people.delete(key)
 if(!r.people.size&&!r.saving)rooms.delete(id)
 }
}
setInterval(clean,5000).unref()
const num=(x,max=1e5)=>Number.isFinite(x)?Math.max(-max,Math.min(max,x)):0
function state(s,old){
 let o={edit:!!s.edit,dead:!!s.dead}
 for(let k of ['x','y','a','vx','vy','cx','cy','hp','maxHP','radius'])o[k]=num(s[k])
 o.ship=Array.isArray(s.ship)?s.ship.slice(0,1600).map(q=>{
 let p={}
 for(let k of ['t','k','rows','cols','i','j','count'])p[k]=Math.trunc(num(q[k],2000))
 if(p.t<0||p.t>5||p.k<0||p.k>10)throw Error()
 p.u=num(q.u,2000)
 p.v=num(q.v,2000)
 p.d=num(q.d,4)
 if(!Number.isInteger(p.d*(p.t===1?2:1))||p.d<0||p.d>=4)throw Error()
 p.cols=Math.min(4,p.cols)
 return p
 }):old?.ship||[]
 o.shots=(s.shots||[]).slice(0,80).map(q=>[num(q[0]),num(q[1]),num(q[2],10)])
 return o
}
// Serialize mutations until storage confirms the previous write for this room.
const pending=new Map()
async function dispatch(d,req){
 const key=d.op==='create'?'create':d.id
 const previous=pending.get(key)||Promise.resolve()
 const work=previous.then(()=>api(d,req))
 const tail=work.catch(()=>{})
 pending.set(key,tail)
 try{return await work}
 finally{if(pending.get(key)===tail)pending.delete(key)}
}
async function api(d,req){
 clean()
 if(d.op==='list')return {rooms:cloud?[]:[...rooms.values()].map(r=>({id:r.id,duel:r.duel,count:r.people.size}))}
 let r=rooms.get(d.id)
 if(d.op==='create'){
 if(rooms.size>=24)return {error:'大厅已满'}
 const store=worldStore(req)
 let id
 do{id=String(crypto.randomInt(100000,1000000))}while(rooms.has(id)||await readWorld(id,store))
 r=openWorld({version:1,id,seed:crypto.randomInt(1,2147483647),duel:!!d.duel,time:Date.now(),ports:[],units:[],effects:[]})
 r.saving=true
 await saveWorld(r,store,true)
 r.saving=false
 }else if(!r&&d.op==='join'&&typeof d.id==='string'&&/^[0-9]{6}$/.test(d.id)){
 if(rooms.size>=24)return {error:'当前在线世界已满，请稍后重试'}
 const saved=await readWorld(d.id,worldStore(req))
 if(saved)r=openWorld(saved)
 }
 if(!r)return {error:'未找到该世界，请核对房间号和服务器'}
 if(['create','join'].includes(d.op)){
 if(r.saving)return {error:'世界正在保存，请稍后重试'}
 if(r.people.size>=5)return {error:'房间已满'}
 const token=crypto.randomUUID(),players=[...r.people.values()],seat=[1,2,3,4,5].find(i=>players.every(p=>p.seat!==i))
 const blue=players.filter(p=>p.team===1).length,red=players.length-blue
 let team=r.duel?([1,2].includes(d.team)?d.team:blue<=red?1:2):1
 if(r.duel&&(team===1?blue:red)>=3)team=3-team
 r.people.set(token,{seat,team,last:Date.now(),seq:0,start:r.seq})
 return {id:r.id,token,seat,team,duel:r.duel,world:snapshot(r),after:r.seq,now:Date.now()}
 }
 let me=r.people.get(d.token)
 if(!me)return {error:'连接已过期，请重新加入'}
 if(d.op==='leave'){r.people.delete(d.token);return {}}
 if(d.op!=='tick')throw Error()
 const peers=[...r.people.values()].filter(p=>p!==me)
 me.last=Date.now()
 const previous=me.state
 me.state=state(d.state,previous)
 // 只保留最近四次运动采样，低频接收端也能复现转弯。换船、重生或进出船坞时断开轨迹。
 if(!previous||previous.edit!==me.state.edit||previous.dead!==me.state.dead||Array.isArray(d.state.ship)){
  me.flightId=crypto.randomUUID()
  me.motion=[]
 }
 const {x,y,a,vx,vy}=me.state
 const time=Number.isFinite(d.state.time)?d.state.time:me.last
 me.motion.push({time,x,y,a,vx,vy})
 if(me.motion.length>4)me.motion.shift()
 let changed=false
 function emit(e){if(e.type!=='pvp')changed=true;r.events.push({...e,i:++r.seq,seat:me.seat});if(r.events.length>1024)r.events.shift()}
 const batch=Array.isArray(d.actions)?d.actions.slice(0,128):[]
 for(let e of batch){
 if(!e)continue
 if(!Number.isSafeInteger(e.seq)||e.seq<=me.seq)continue
 me.seq=e.seq
 if((e.type==='well'||e.type==='fold')&&!me.state.edit&&!me.state.dead){
  if(!Number.isFinite(e.x)||!Number.isFinite(e.y)||Math.max(Math.abs(e.x),Math.abs(e.y))>34000)continue
  let event={type:e.type,x:e.x,y:e.y,at:Date.now(),id:crypto.randomUUID()}
  if(e.type==='fold'){
   if(!Number.isFinite(e.dx)||!Number.isFinite(e.dy)||Math.hypot(e.dx,e.dy)>64000)continue
   event.dx=e.dx;event.dy=e.dy
  }
  r.effects.push(event)
  emit(event)
  continue
 }
 let other=peers.find(p=>p.seat===e.to&&p.team!==me.team)
 if(e.type==='pvp'&&r.duel&&other?.state&&!me.state.edit&&!other.state.edit&&!other.state.dead&&!me.state.dead&&Math.hypot(me.state.x-other.state.x,me.state.y-other.state.y)<2500){
 emit({type:'pvp',to:other.seat,n:Math.max(0,num(e.n,5000))})
 }
 if(e.type==='port'&&Number.isInteger(e.id)&&e.id>0&&e.id<87&&!r.ports.has(e.id)){
 r.ports.set(e.id,me.team);emit({type:'port',id:e.id})
 }
 if(e.type==='hit'&&typeof e.key==='string'&&e.key.length<50){
 let u=r.units.get(e.key)
 if(!u||u.until<Date.now())u={h:num(e.max,3000),until:Infinity}
 if(u.h<=0)continue
 u.h=Math.max(0,u.h-Math.max(0,num(e.n,5000)))
 if(!u.h)u.until=Date.now()+( /^z(?:900[0-4]|1[01][0-9]{3})$/.test(e.key)?1800000:e.enemy?120000:85000)
 r.units.set(e.key,u);emit({type:'unit',key:e.key,h:u.h,until:u.until})
 }
 }
 if(changed){
  try{await saveWorld(r,worldStore(req))}
  catch(err){rooms.delete(r.id);throw err}
 }
 // 已确认的船体布局无需在每次位置更新时重发。旧客户端仍接收完整布局。
 const known=Array.isArray(d.knownFlights)?d.knownFlights.slice(0,4):[]
 const snapshots=peers.map(p=>{
  const snapshot={seat:p.seat,team:p.team,flightId:p.flightId,motion:p.motion,...p.state}
  if(known.includes(p.flightId))delete snapshot.ship
  return snapshot
 })
 const gap=d.after<r.seq-r.events.length
 return {world:gap?snapshot(r):undefined,now:Date.now(),peers:snapshots,clock:(Date.now()-r.time)/1000,events:gap?[]:r.events.filter(e=>e.i>num(d.after,1e10)&&(e.type!=='pvp'||e.i>me.start)),seq:r.seq,ack:me.seq,ports:[...r.ports]}
}
http.createServer(async(req,res)=>{
 res.setHeader('Cache-Control','no-store')
 res.setHeader('X-Content-Type-Options','nosniff')
 res.setHeader('X-Frame-Options','DENY')
 if(!cloud&&(!local(req.socket.remoteAddress)||req.headers.host!==ip+':'+port)){res.writeHead(403);return res.end()}
 try{
 if(cloud&&req.url.startsWith('/cloud-save/'))return await handleCloudSave(req,res)
 if(req.method==='GET'&&req.url==='/'){res.setHeader('Content-Type','text/html;charset=utf-8');return res.end(fs.readFileSync(path.join(__dirname,'tidal.html')))}
 if(req.method!=='POST'||req.url!=='/room'||(cloud?req.headers['sec-fetch-site']!=='same-origin':req.headers.origin!==('http://'+ip+':'+port))||req.headers['content-type']!=='application/json'){res.writeHead(404);return res.end()}
 let data='';for await(let chunk of req){data+=chunk;if(data.length>240000)throw Error()}
 res.setHeader('Content-Type','application/json;charset=utf-8');res.end(JSON.stringify(await dispatch(JSON.parse(data),req)))
 }catch(err){console.error('Room request failed',String(err.code||err.name).slice(0,60));res.writeHead(400);res.end()}
}).listen(port,ip,()=>console.log('TIDAL LAN   http://'+ip+':'+port+'/   Ctrl+C to stop'))
