const http=require("node:http"),fs=require("node:fs"),path=require("node:path"),os=require("node:os"),crypto=require("node:crypto")
const nics=Object.values(os.networkInterfaces()).flat().filter(v=>v.family==="IPv4"&&!v.internal&&/^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(v.address))
const cloud=process.env.TIDAL_CLOUD==="1"
const password=process.env.TIDAL_ACCESS_PASSWORD
if(cloud&&(!password||password.length<16))throw Error("Set TIDAL_ACCESS_PASSWORD to at least 16 characters.")
const ip=cloud?"0.0.0.0":process.argv[2]||nics.at(-1)?.address||'127.0.0.1',port=Number(cloud?(process.env.PORT||8080):(process.argv[3]||8787))
const nic=nics.find(v=>v.address===ip)
if(!cloud&&!nic&&ip!=='127.0.0.1')throw Error('Use an address on the private LAN.')
const ipv4=s=>s.split('.').reduce((a,b)=>(a<<8)+Number(b),0)
const local=s=>s===ip||nic&&(ipv4(s)&ipv4(nic.netmask))===(ipv4(ip)&ipv4(nic.netmask))
const rooms=new Map(),idle=30000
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
 for(let k of ['x','y','a','vx','vy','cx','cy','hp','radius'])o[k]=num(s[k])
 o.ship=Array.isArray(s.ship)?s.ship.slice(0,1200).map(q=>{
 let p={}
 for(let k of ['t','u','v','d','k','rows','cols','i','j','count'])p[k]=Math.trunc(num(q[k],2000))
 if(p.t<0||p.t>5||p.k<0||p.k>7)throw Error()
 p.cols=Math.min(3,p.cols);return p
 }):old?.ship||[]
 o.shots=(s.shots||[]).slice(0,80).map(q=>[num(q[0]),num(q[1]),num(q[2],5)])
 return o
}
function api(d){
 clean()
 if(d.op==='list')return {rooms:[...rooms.values()].map(r=>({id:r.id,duel:r.duel,count:r.people.size}))}
 let r=rooms.get(d.id)
 if(d.op==='create'){
 if(rooms.size>=24)return {error:'大厅已满'}
 let id;do{id=String(crypto.randomInt(100000,1000000))}while(rooms.has(id))
 r={id,people:new Map(),duel:!!d.duel,time:Date.now(),events:[],seq:0,units:new Map(),ports:new Map()}
 rooms.set(id,r)
 }
 if(!r)return {error:'房间不存在或已关闭'}
 if(['create','join'].includes(d.op)){
 if(r.people.size>=5)return {error:'房间已满'}
 const token=crypto.randomUUID(),players=[...r.people.values()],seat=[1,2,3,4,5].find(i=>players.every(p=>p.seat!==i))
 const blue=players.filter(p=>p.team===1).length,red=players.length-blue
 let team=r.duel?([1,2].includes(d.team)?d.team:blue<=red?1:2):1
 if(r.duel&&(team===1?blue:red)>=3)team=3-team
 r.people.set(token,{seat,team,last:Date.now(),seq:0,start:r.seq})
 return {id:r.id,token,seat,team,duel:r.duel}
 }
 let me=r.people.get(d.token)
 if(!me)return {error:'连接已过期，请重新加入'}
 if(d.op==='leave'){r.people.delete(d.token);return {}}
 if(d.op!=='tick')throw Error()
 const peers=[...r.people.values()].filter(p=>p!==me)
 me.last=Date.now();me.state=state(d.state,me.state)
 function emit(e){r.events.push({...e,i:++r.seq,seat:me.seat});if(r.events.length>1024)r.events.shift()}
 for(let e of (d.actions||[]).slice(0,128)){
 if(!Number.isSafeInteger(e.seq)||e.seq<=me.seq)continue
 me.seq=e.seq
 let other=peers.find(p=>p.seat===e.to&&p.team!==me.team)
 if(e.type==='pvp'&&r.duel&&other?.state&&!me.state.edit&&!other.state.edit&&!other.state.dead&&!me.state.dead&&Math.hypot(me.state.x-other.state.x,me.state.y-other.state.y)<2500){
 emit({type:'pvp',to:other.seat,n:Math.max(0,num(e.n,100))})
 }
 if(e.type==='port'&&Number.isInteger(e.id)&&e.id>0&&e.id<87&&!r.ports.has(e.id)){
 r.ports.set(e.id,me.team);emit({type:'port',id:e.id})
 }
 if(e.type==='hit'&&typeof e.key==='string'&&e.key.length<50){
 let u=r.units.get(e.key)
 if(!u||u.until<Date.now())u={h:num(e.max,160),until:Infinity}
 if(u.h<=0)continue
 u.h=Math.max(0,u.h-Math.max(0,num(e.n,200)))
 if(!u.h)u.until=Date.now()+(e.enemy?120000:85000)
 r.units.set(e.key,u);emit({type:'unit',key:e.key,h:u.h})
 }
 }
 return {peers:peers.map(p=>({seat:p.seat,team:p.team,...p.state})),clock:(Date.now()-r.time)/1000,events:r.events.filter(e=>e.i>num(d.after,1e10)&&(e.type!=='pvp'||e.i>me.start)),seq:r.seq,ack:me.seq,ports:[...r.ports]}
}
http.createServer(async(req,res)=>{
 res.setHeader('Cache-Control','no-store')
 res.setHeader('X-Content-Type-Options','nosniff')
 res.setHeader('X-Frame-Options','DENY')
 if(cloud){
 const supplied=Buffer.from(req.headers.authorization||'')
 const required=Buffer.from('Basic '+Buffer.from('pilot:'+password).toString('base64'))
 if(supplied.length!==required.length||!crypto.timingSafeEqual(supplied,required)){
 res.writeHead(401,{'WWW-Authenticate':'Basic realm="Tidal"'});return res.end('Authentication required')
 }
 }else if(!local(req.socket.remoteAddress)||req.headers.host!==ip+':'+port){res.writeHead(403);return res.end()}
 try{
 if(req.method==='GET'&&req.url==='/'){res.setHeader('Content-Type','text/html;charset=utf-8');return res.end(fs.readFileSync(path.join(__dirname,'tidal.html')))}
 if(req.method!=='POST'||req.url!=='/room'||(cloud?req.headers['sec-fetch-site']!=='same-origin':req.headers.origin!==('http://'+ip+':'+port))||req.headers['content-type']!=='application/json'){res.writeHead(404);return res.end()}
 let data='';for await(let chunk of req){data+=chunk;if(data.length>240000)throw Error()}
 res.setHeader('Content-Type','application/json;charset=utf-8');res.end(JSON.stringify(api(JSON.parse(data))))
 }catch{res.writeHead(400);res.end()}
}).listen(port,ip,()=>console.log('TIDAL LAN   http://'+ip+':'+port+'/   Ctrl+C to stop'))
