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
 const actions=[{seq:1,type:'well',x:133,y:-11},{seq:2,type:'fold',x:10,y:20,dx:100,dy:20},{seq:3,type:'port',id:5},{seq:4,type:'hit',key:'z9000',max:1600,n:5000,enemy:true}]
 await tick(a,actions)
 await tick(a,actions)
 const seen=await tick(b)
 assert.deepEqual(seen.events.map(e=>e.type),['well','fold','port','unit'])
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
 assert.deepEqual(restored.world.ports,[[5,1]])
 assert.ok(!JSON.stringify(restored.world).includes(a.token))
 console.log('PASS: live sync, retry, late join, isolation, empty room, restart')
}
main().finally(async()=>{
 if(child?.exitCode===null&&!child.killed)await stop()
 for(let file of fs.readdirSync(dir))if(/^\d{6}\.json$/.test(file))fs.unlinkSync(path.join(dir,file))
 fs.rmdirSync(dir)
})
