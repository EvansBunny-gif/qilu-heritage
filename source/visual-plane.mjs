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
function features({w,h,raw,contrast}){
  const points=[]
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
  return points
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

function triangulate(a,b,first,next,k){
  const u=ray(a,first,k),v=ray(b,next,k),c=u.dot(v),den=1-c*c
  if(c<=0||den<.0025)return null
  const base=eye(next).sub(eye(first)), p=base.dot(u),q=base.dot(v)
  const t=(p-c*q)/den,s=(c*p-q)/den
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
  return {plane,center,support,group:[],source:'visual',inliers:inliers.length}
}

export class VisualPlaneDetector {
  reset(){this.reference=this.previous=this.tracks=null;this.reason='等待多帧观测';this.counts={}}
  constructor(intrinsics){this.intrinsics=intrinsics;this.reset()}

  sample(frame,world,time,up){
    const image=images(frame)
    const k={...this.intrinsics,step:image.step}
    if(!this.reference||time-this.reference.time>1800||this.tracks.length<observations){
      this.reference={world:world.clone(),time}
      this.previous=image
      this.tracks=features(image).map(p=>[p,p])
      this.reason=this.tracks.length<observations?'局部特征不足':'等待平移视差'
      return null
    }
    this.tracks=this.tracks.flatMap(([a,b,c])=>{
      const next=track(this.previous,image,b)
      return next?[[a,next,c]]:[]
    })
    this.previous=image
    this.counts={tracks:this.tracks.length}
    const first=this.reference.world
    if(this.tracks.length<observations){this.reason='前后向匹配不足';return null}
    if(eye(world).distanceTo(eye(first))<.12){this.reason='平移视差不足';return null}
    const rows=planarMatches(this.tracks,image.w,image.h)
    if(rows.length<Math.max(observations,this.tracks.length*.65)){this.reason='单应性内点不足';return null}
    const firstInverse=first.clone().invert(), nextInverse=world.clone().invert()
    let pairPoints=0, thirdViews=0
    const points=rows.flatMap(row=>{
      const [a,b,c]=row, point=triangulate(a,b,first,world,k)
      if(!point||error(point,a,firstInverse,k)>1.5||error(point,b,nextInverse,k)>1.5)return []
      pairPoints++
      if(!c){row[2]={point,p:b,world:world.clone(),time};return []}
      if(time-c.time<110||eye(c.world).distanceTo(eye(world))<.08)return []
      thirdViews++
      // 直接约束三幅图的像素误差，避免固定地图单位的深度差随场景尺度失真。
      const thirdInverse=c.world.clone().invert()
      const refined=point.lerp(c.point,.5)
      return error(refined,a,firstInverse,k)<=1.8&&error(refined,b,nextInverse,k)<=1.8&&
        error(refined,c.p,thirdInverse,k)<=1.8?[refined]:[]
    })
    this.counts={tracks:this.tracks.length,homography:rows.length,pairPoints,thirdViews,triangulated:points.length}
    if(points.length<observations){this.reason='三视图深度支持不足';return null}
    if(!up){this.reason='等待可信重力方向';return null}
    const result=fit(points,eye(world),up)
    this.reason=result?'通过':'三维平面分布或水平约束不足'
    return result
  }
}
