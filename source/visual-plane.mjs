import {Plane, Vector3} from 'three'

const V = Vector3
const patch = 3
const search = 9
const observations = 10

function images(frame) {
  const {width, height, data} = frame
  const step = Math.max(1, Math.floor(Math.max(width,height)/320))
  const w = Math.floor(width/step), h = Math.floor(height/step)
  const raw = new Float32Array(w*h), contrast = new Float32Array(w*h)
  for(let y=0;y<h;y++) for(let x=0;x<w;x++){
    const i=4*((y*step)*width+x*step)
    raw[y*w+x]=.299*data[i]+.587*data[i+1]+.114*data[i+2]
  }
  for(let y=2;y<h-2;y++) for(let x=2;x<w-2;x++){
    const i=y*w+x
    const a=raw[i-2], b=raw[i+2], c=raw[i-2*w], d=raw[i+2*w], v=raw[i]
    contrast[i]=(v-(a+b+c+d)/4)*20/
      Math.max(5,Math.max(v,a,b,c,d)-Math.min(v,a,b,c,d))
  }
  return {w,h,step,raw,contrast}
}

// 中央附近分格找双向梯度，保留木纹交点及桌沿角点。
function features({w,h,raw,contrast},survivors=[]){
  const points=[...survivors]
  for(const data of [raw,contrast]) for(let row=0;row<5;row++) for(let col=0;col<7;col++){
    let best=5,point
    for(let y=Math.ceil(h*(.23+row*.125));y<h*(.23+(row+1)*.125)-2;y+=2)
      for(let x=Math.ceil(w*(.16+col*.097));x<w*(.16+(col+1)*.097)-2;x+=2){
        let xx=0,yy=0,xy=0
        for(let dy=-2;dy<=2;dy++) for(let dx=-2;dx<=2;dx++){
          const i=(y+dy)*w+x+dx, gx=data[i+1]-data[i-1],gy=data[i+w]-data[i-w]
          xx+=gx*gx; yy+=gy*gy; xy+=gx*gy
        }
        const score=(xx+yy-Math.hypot(xx-yy,2*xy))/50
        if(score>best && !points.some(p=>Math.hypot(p.x-x,p.y-y)<6)){
          best=score; point={x,y,channel:data===raw?'raw':'contrast'}
        }
      }
    if(point)points.push(point)
  }
  return points.slice(survivors.length)
}

function match(from,to,p){
  const {x,y,channel}=p, a=from[channel],b=to[channel],{w,h}=from
  if(x<search+patch+2||y<search+patch+2||x>=w-search-patch-2||y>=h-search-patch-2)return null
  const values=[]
  for(let dy=-patch;dy<=patch;dy++) for(let dx=-patch;dx<=patch;dx++)values.push(a[(y+dy)*w+x+dx])
  const n=values.length, mean=values.reduce((s,v)=>s+v,0)/n
  const centered=values.map(v=>v-mean), energy=centered.reduce((s,v)=>s+v*v,0)
  if(energy<n*3)return null
  let best=.78,point
  const scores=[]
  for(let ty=y-search;ty<=y+search;ty++) for(let tx=x-search;tx<=x+search;tx++){
    let sum=0,squares=0,dot=0,i=0
    for(let dy=-patch;dy<=patch;dy++) for(let dx=-patch;dx<=patch;dx++){
      const value=b[(ty+dy)*w+tx+dx]
      sum+=value; squares+=value*value; dot+=value*centered[i++]
    }
    const variance=squares-sum*sum/n
    const score=variance>n*3?dot/Math.sqrt(energy*variance):0
    scores.push({x:tx,y:ty,score})
    if(score>best){best=score;point={x:tx,y:ty,channel}}
  }
  return point&&!scores.some(q=>q.score>best-.035&&Math.hypot(q.x-point.x,q.y-point.y)>2)?point:null
}

function track(from,to,p){
  const next=match(from,to,p)
  const back=next&&match(to,from,next)
  return back&&Math.hypot(back.x-p.x,back.y-p.y)<=1?next:null
}

function homography(rows, indices, w, h){
  const equations=indices.flatMap(i=>{
    const [a,b]=rows[i],x=a.x/w,y=a.y/h,u=b.x/w,v=b.y/h
    return [[x,y,1,0,0,0,-u*x,-u*y,u],[0,0,0,x,y,1,-v*x,-v*y,v]]
  })
  for(let i=0;i<8;i++){
    let best=i
    for(let j=i+1;j<8;j++)if(Math.abs(equations[j][i])>Math.abs(equations[best][i]))best=j
    ;[equations[i],equations[best]]=[equations[best],equations[i]]
    const pivot=equations[i][i]
    if(Math.abs(pivot)<1e-7)return null
    equations[i]=equations[i].map(v=>v/pivot)
    for(let j=0;j<8;j++)if(j!==i){
      const factor=equations[j][i]
      equations[j]=equations[j].map((v,k)=>v-factor*equations[i][k])
    }
  }
  return equations.map(r=>r[8])
}

function planarMatches(rows,w,h){
  let best=[],state=771
  for(let i=0;i<80;i++){
    const indices=new Set()
    while(indices.size<4){
      state=(Math.imul(1664525,state)+1013904223)>>>0
      indices.add(Math.floor(state/2**32*rows.length))
    }
    const m=homography(rows,[...indices],w,h)
    if(!m)continue
    const passed=rows.filter(([a,b])=>{
      const x=a.x/w,y=a.y/h,d=m[6]*x+m[7]*y+1
      return Math.hypot((m[0]*x+m[1]*y+m[2])*w/d-b.x,(m[3]*x+m[4]*y+m[5])*h/d-b.y)<=1.8
    })
    if(passed.length>best.length)best=passed
  }
  return best
}

function ray(p,world,k){
  return new V((p.x*k.step-k.cx)/k.fx,(k.cy-p.y*k.step)/k.fy,-1).transformDirection(world)
}
const eye=world=>new V().setFromMatrixPosition(world)

function rotationDisparity(direction,p,inverse,k){
  const v=direction.clone().transformDirection(inverse)
  if(v.z>=0)return Infinity
  return Math.hypot(k.cx-k.fx*v.x/v.z-p.x*k.step,k.cy+k.fy*v.y/v.z-p.y*k.step)/k.step
}

function triangulate(a,b,first,next,inverse,k,metrics,counts){
  const u=ray(a,first,k),v=ray(b,next,k),c=u.dot(v),den=1-c*c
  const disparity=rotationDisparity(u,b,inverse,k)
  if(Number.isFinite(disparity))metrics('视差像素',disparity*k.step)
  if(c>0)metrics('夹角度',Math.acos(Math.min(1,c))*180/Math.PI)
  // 世界射线夹角和去旋转像素差同时成立，才使用这对观测。
  if(c<=0||den<.000144||!Number.isFinite(disparity)||disparity<2.5)return null
  const base=eye(next).sub(eye(first)), p=base.dot(u),q=base.dot(v)
  const t=(p-c*q)/den,s=(c*p-q)/den
  counts.angularBaseline++
  return t>.5&&t<100&&s>.5&&s<100?eye(first).addScaledVector(u,t).lerp(eye(next).addScaledVector(v,s),.5):null
}

function error(point,p,inverse,k){
  const v=point.clone().applyMatrix4(inverse)
  if(v.z>=0)return Infinity
  return Math.hypot(k.cx-k.fx*v.x/v.z-p.x*k.step,k.cy+k.fy*v.y/v.z-p.y*k.step)/k.step
}

function hull(points,center,normal){
  const axis=points[0].clone().sub(center).normalize()
  const side=new V().crossVectors(normal,axis)
  const ordered=points.map(p=>({p,x:axis.dot(p),y:side.dot(p)})).sort((a,b)=>a.x-b.x||a.y-b.y)
  const half=values=>{
    const result=[]
    for(const c of values){
      while(result.length>=2){
        const [a,b]=result.slice(-2)
        if((b.x-a.x)*(c.y-a.y)-(b.y-a.y)*(c.x-a.x)>0)break
        result.pop()
      }
      result.push(c)
    }
    return result.slice(0,-1)
  }
  return [...half(ordered),...half(ordered.reverse())].map(v=>v.p)
}

function fit(points, camera, up){
  let best, seed=731
  const pick=()=>{
    seed=(Math.imul(1664525,seed)+1013904223)>>>0
    return Math.floor(seed/2**32*points.length)
  }
  for(let trial=0;trial<160;trial++){
    const i=pick(),j=pick(),k=pick()
    const a=points[i], b=points[j],c=points[k]
    const normal=new V().crossVectors(b.clone().sub(a),c.clone().sub(a))
    if(normal.length()<.12)continue
    normal.normalize()
    if(Math.abs(normal.dot(up))<.94)continue
    const plane=new Plane().setFromNormalAndCoplanarPoint(normal,a)
    const inliers=points.filter(p=>Math.abs(plane.distanceToPoint(p))<.09)
    if(!best||inliers.length>best.inliers.length)best={plane,inliers}
  }
  if(!best||best.inliers.length<Math.max(observations,points.length*.8))return null
  const {plane,inliers}=best, center=inliers.reduce((v,p)=>v.add(p),new V()).multiplyScalar(1/inliers.length)
  plane.setFromNormalAndCoplanarPoint(plane.normal,center)
  if(plane.distanceToPoint(camera)<0)plane.negate()
  if(plane.distanceToPoint(camera)<=.25)return null
  const support=hull(inliers.map(p=>plane.projectPoint(p,new V())),center,plane.normal)
  if(support.length<3)return null
  const span=support.reduce((max,p)=>Math.max(max,p.distanceToSquared(center)),0)
  const area=support.reduce((sum,p,i)=>sum+new V().crossVectors(
    p.clone().sub(center),support[(i+1)%support.length].clone().sub(center)).dot(plane.normal)/2,0)
  if(area<span*.12)return null
  return {plane,center,support,group:[],source:'visual',inliers:inliers.length}
}

export class VisualPlaneDetector {
  reset(){
    this.references=[]
    this.previous=this.preview=null
    this.reason='等待多帧观测'
    this.counts={}
    this.metrics={}
    this.changes=[]
  }
  constructor(intrinsics){this.intrinsics=intrinsics;this.reset()}

  metric(name,value){
    if(!Number.isFinite(value))return
    const m=this.metrics[name]??={max:0,bins:[0,0,0,0,0,0]}
    m.max=Math.max(m.max,value)
    const bin=[.5,1,2,4,8].findIndex(n=>value<n)
    m.bins[bin<0?5:bin]++
  }

  sample(frame,world,time,up){
    const image=images(frame)
    const k={...this.intrinsics,step:image.step}
    this.preview=null
    this.counts={}
    this.changes=[]
    this.reason='等待双视图基线'
    const inverse=world.clone().invert()
    const currentEye=eye(world)
    let confirmed
    for(const ref of this.references){
      ref.tracks=ref.tracks.filter(row=>{
        const next=track(this.previous,image,row[1])
        if(!next)return false
        row[1]=next
        return true
      })
      const ageMs=time-ref.time
      if(ref.tracks.length<observations||ageMs>2400){
        ref.expired=true
        this.changes.push({id:ref.id,ageMs,tracks:ref.tracks.length,
          beforePair:!ref.pair,reason:ageMs>2400?'参考到期':'轨迹不足'})
        continue
      }
      confirmed=this.observe(ref,world,inverse,currentEye,time,k,image,up)
      if(confirmed)break
    }
    this.references=this.references.filter(ref=>!ref.expired)
    const newest=this.references.at(-1)
    if(!confirmed&&(!newest||this.references.length<2&&time-newest.time>=600)){
      const survivors=this.references.flatMap(ref=>ref.tracks.map(row=>row[1]))
      const tracks=features(image,survivors).map(p=>[p,p])
      if(tracks.length>=observations){
        const id=(this.serial??0)+1
        this.serial=id
        this.references.push({id,world:world.clone(),inverse,time,tracks})
        this.changes.push({id,ageMs:0,tracks:tracks.length,reason:'新参考'})
      }else if(!newest)this.reason='局部特征不足'
    }
    this.previous=image
    return confirmed??null
  }

  observe(ref,world,inverse,currentEye,time,k,image,up){
    const counts=this.counts[ref.id]={ageMs:time-ref.time,tracks:ref.tracks.length}
    const metric=(name,value)=>this.metric(name,value)
    const report=(reason,value=null)=>{
      counts.reason=reason
      if(!this.preview||value)this.reason=reason
      return value
    }
    if(ref.pair){
      const entries=ref.tracks.filter(row=>row[2])
      counts.pairSurvivors=entries.length
      if(entries.length<observations){
        ref.pair=null
        for(const row of entries)delete row[2]
        return report('第三视图轨迹不足')
      }
      if(up&&Math.abs(ref.pair.surface.plane.normal.dot(up))>=.94)
        this.preview={...ref.pair.surface,confirmed:false}
      if(time-ref.pair.time<110)return report('等待独立第三视图时间')
      const points=[]
      counts.thirdBaseline=counts.thirdRejected=0
      for(const [,b,{point,p}] of entries){
        const disparity=rotationDisparity(ray(p,ref.pair.world,k),b,inverse,k)
        if(!Number.isFinite(disparity)||disparity<1.5)continue
        counts.thirdBaseline++
        const residual=error(point,b,inverse,k)
        metric('第三视图重投影像素',residual*k.step)
        if(residual>1.8){counts.thirdRejected++;continue}
        points.push(point)
      }
      counts.thirdPoints=points.length
      if(counts.thirdBaseline<observations)return report('等待第三视图视差')
      if(points.length<Math.max(observations,counts.thirdBaseline*.8)){
        if(counts.thirdRejected>=observations){
          ref.pair=null
          for(const row of entries)delete row[2]
        }
        return report('第三视图重投影拒绝')
      }
      if(!up)return report('等待可信重力方向')
      const result=fit(points,currentEye,up)
      return result?report('通过',result):report('第三视图平面拟合拒绝')
    }
    const rows=planarMatches(ref.tracks,image.w,image.h)
    counts.homography=rows.length
    if(rows.length<Math.max(observations,ref.tracks.length*.65))return report('单应性内点不足')
    const pair=[]
    counts.angularBaseline=counts.triangulated=counts.pairRejected=0
    for(const row of rows){
      const [a,b]=row
      const point=triangulate(a,b,ref.world,world,inverse,k,metric,counts)
      if(!point)continue
      counts.triangulated++
      const residual=Math.max(error(point,a,ref.inverse,k),error(point,b,inverse,k))
      metric('双视图重投影像素',residual*k.step)
      if(residual>1.5){counts.pairRejected++;continue}
      pair.push({row,point,p:b})
    }
    counts.pairPoints=pair.length
    if(counts.angularBaseline<observations)return report('等待双视图视差')
    if(counts.triangulated<observations)return report('双视图正深度支持不足')
    if(pair.length<observations)return report('双视图重投影支持不足')
    if(!up)return report('等待可信重力方向')
    const surface=fit(pair.map(v=>v.point),currentEye,up)
    if(!surface)return report('双视图平面拟合拒绝')
    for(const {row,point,p} of pair){
      if(Math.abs(surface.plane.distanceToPoint(point))<.09)row[2]={point,p}
    }
    ref.pair={world:world.clone(),time,surface}
    this.preview={...surface,confirmed:false}
    counts.reason=this.reason='双视图通过，等待独立第三视图'
    return null
  }
}
