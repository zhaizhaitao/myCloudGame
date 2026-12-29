const {spawn}=require('node:child_process')
const {once}=require('node:events')
const fs=require('node:fs'),path=require('node:path'),assert=require('node:assert/strict')
const dir=fs.mkdtempSync(path.join(require('node:os').tmpdir(),'tidal-world-'))
const url='http://127.0.0.1:19787'
let child
async function start(){
 child=spawn(process.execPath,['tidal-lan.cjs','127.0.0.1','19787'],{env:{...process.env,TIDAL_WORLD_DIR:dir,TIDAL_CLOUD:'0'},windowsHide:true})
 await once(child.stdout,'data')
}
async function stop(){
 child.kill()
 await once(child,'exit')
}
async function call(data){
 const response=await fetch(url+'/room',{method:'POST',headers:{Origin:url,'Content-Type':'application/json'},body:JSON.stringify(data),signal:AbortSignal.timeout(3000)})
 assert.equal(response.status,200)
 return response.json()
}
const tick=(p,actions=[],after=p.after)=>call({id:p.id,token:p.token,op:'tick',state:{edit:false},actions,after})
async function main(){
 await start()
 const a=await call({op:'create'}),id=a.id
 const b=await call({op:'join',id})
 assert.equal(a.world.seed,b.world.seed)
 const engine={u:1+Math.SQRT1_2/2,v:-Math.SQRT1_2/2,d:2.5,t:1,k:3,cols:4,rows:4,i:0,j:0,count:16}
 await call({op:'tick',id,token:a.token,state:{ship:[engine],time:100},actions:[],after:a.after})
 const first=(await tick(b)).peers[0]
 assert.deepEqual(first.ship,[engine])
 const observe=async()=> (await call({op:'tick',id,token:b.token,state:{},knownFlights:[first.flightId]})).peers[0]
 assert.deepEqual((await observe()).motion,first.motion)
 for(let time=180;time<=500;time+=80)await call({op:'tick',id,token:a.token,state:{time,x:time/2}})
 const moving=await observe()
 assert.equal(moving.ship,undefined)
 assert.deepEqual(moving.motion.map(p=>p.time),[260,340,420,500])
 assert.equal(moving.x,250)
 await call({op:'tick',id,token:a.token,state:{edit:true,time:580}})
 const docked=await observe()
 assert.notEqual(docked.flightId,first.flightId)
 assert.equal(docked.motion.length,1)
 assert.deepEqual(docked.ship,[engine])
 const actions=[{seq:1,type:'well',x:133,y:-11},{seq:2,type:'fold',x:10,y:20,dx:100,dy:20},{seq:3,type:'port',id:5},{seq:4,type:'hit',key:'z9000',max:1600,n:5000,enemy:true}]
 await tick(a,actions)
 await tick(a,actions)
 const seen=await tick(b)
 assert.deepEqual(seen.events.map(e=>e.type),['well','fold','port','unit'])
 const struck=Date.now()
 const building={type:'hit',key:'z10000',max:55,n:55,enemy:true}
 await tick(a,[{...building,seq:5}])
 await tick(b,[{...building,seq:1}])
 const kills=(await tick(b)).events.filter(e=>e.key===building.key)
 assert.equal(kills.length,1)
 assert.ok(kills[0].until>=struck+1800000&&kills[0].until<=Date.now()+1800000)
 const late=await call({op:'join',id})
 assert.equal(late.world.effects.length,2)
 assert.equal((await tick(late)).events.length,0)
 for(let p of [a,b,late])await call({op:'leave',id,token:p.token})
 const other=await call({op:'create'})
 assert.notEqual(a.world.seed,other.world.seed)
 assert.equal(other.world.effects.length,0)
 const back=await call({op:'join',id})
 assert.deepEqual(back.world,late.world)
 await stop()
 await start()
 const restored=await call({op:'join',id})
 assert.deepEqual(restored.world,late.world)
 assert.equal(restored.world.units[0][1].h,0)
 assert.equal(restored.world.units.find(([key])=>key===building.key)[1].until,kills[0].until)
 assert.deepEqual(restored.world.ports,[[5,1]])
 assert.ok(!JSON.stringify(restored.world).includes(a.token))
 console.log('PASS: live sync, retry, late join, isolation, empty room, restart')
}
main().finally(async()=>{
 if(child?.exitCode===null&&!child.killed)await stop()
 for(let file of fs.readdirSync(dir))if(/^\d{6}\.json$/.test(file))fs.unlinkSync(path.join(dir,file))
 fs.rmdirSync(dir)
})
