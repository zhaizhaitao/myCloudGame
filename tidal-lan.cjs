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
function saveWorld(r){
 const file=worldFile(r.id)
 const tmp=file+'.tmp'
 try{
  fs.writeFileSync(tmp,JSON.stringify(snapshot(r)),{flush:true})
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
 if(!r.people.size)rooms.delete(id)
 }
}
setInterval(clean,5000).unref()
const num=(x,max=1e5)=>Number.isFinite(x)?Math.max(-max,Math.min(max,x)):0
function state(s,old){
 let o={edit:!!s.edit,dead:!!s.dead}
 for(let k of ['x','y','a','vx','vy','cx','cy','hp','maxHP','radius'])o[k]=num(s[k])
 o.ship=Array.isArray(s.ship)?s.ship.slice(0,1200).map(q=>{
 let p={}
 for(let k of ['t','u','v','d','k','rows','cols','i','j','count'])p[k]=Math.trunc(num(q[k],2000))
 if(p.t<0||p.t>5||p.k<0||p.k>10)throw Error()
 p.cols=Math.min(3,p.cols);return p
 }):old?.ship||[]
 o.shots=(s.shots||[]).slice(0,80).map(q=>[num(q[0]),num(q[1]),num(q[2],10)])
 return o
}
function api(d){
 clean()
 if(d.op==='list')return {rooms:cloud?[]:[...rooms.values()].map(r=>({id:r.id,duel:r.duel,count:r.people.size}))}
 let r=rooms.get(d.id)
 if(d.op==='create'){
 if(rooms.size>=24)return {error:'大厅已满'}
 let id
 do{id=String(crypto.randomInt(100000,1000000))}while(rooms.has(id)||fs.existsSync(worldFile(id)))
 r=openWorld({version:1,id,seed:crypto.randomInt(1,2147483647),duel:!!d.duel,time:Date.now(),ports:[],units:[],effects:[]})
 saveWorld(r)
 }else if(!r&&d.op==='join'&&typeof d.id==='string'&&/^[0-9]{6}$/.test(d.id)&&fs.existsSync(worldFile(d.id))){
 if(rooms.size>=24)return {error:'当前在线世界已满，请稍后重试'}
 r=openWorld(JSON.parse(fs.readFileSync(worldFile(d.id),'utf8')))
 }
 if(!r)return {error:'未找到该世界，请核对房间号和服务器'}
 if(['create','join'].includes(d.op)){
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
 me.last=Date.now();me.state=state(d.state,me.state)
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
 if(!u.h)u.until=Date.now()+( /^z900[0-4]$/.test(e.key)?1800000:e.enemy?120000:85000)
 r.units.set(e.key,u);emit({type:'unit',key:e.key,h:u.h,until:u.until})
 }
 }
 if(changed)saveWorld(r)
 const gap=d.after<r.seq-r.events.length
 return {world:gap?snapshot(r):undefined,now:Date.now(),peers:peers.map(p=>({seat:p.seat,team:p.team,...p.state})),clock:(Date.now()-r.time)/1000,events:gap?[]:r.events.filter(e=>e.i>num(d.after,1e10)&&(e.type!=='pvp'||e.i>me.start)),seq:r.seq,ack:me.seq,ports:[...r.ports]}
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
 res.setHeader('Content-Type','application/json;charset=utf-8');res.end(JSON.stringify(api(JSON.parse(data))))
 }catch{res.writeHead(400);res.end()}
}).listen(port,ip,()=>console.log('TIDAL LAN   http://'+ip+':'+port+'/   Ctrl+C to stop'))
