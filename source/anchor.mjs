import {Matrix4, Vector3, Quaternion, Plane, Ray, Vector4} from 'three'

const V = Vector3
const position = m => new V().setFromMatrixPosition(m)
const rotation = m => new Quaternion().setFromRotationMatrix(m)
export const size = 0.65

// object-fit: contain 的黑边没有对应的相机像素。
export function screenPoint(x, y, rect, w, h) {
  const scale = Math.min(rect.width/w, rect.height/h)
  const u = 2*(x-rect.left-rect.width/2)/(scale*w)
  const v = -2*(y-rect.top-rect.height/2)/(scale*h)
  return Math.abs(u)<=1 && Math.abs(v)<=1 ? {x:u,y:v} : null
}

// 只统计有双向亮度变化的网格，不调用上游存在越界读取的 getFramePoints。
export function texture({width:w,height:h,data}) {
  const cells = new Uint32Array(12)
  for(let y=3;y<h-3;y+=5) for(let x=3;x<w-3;x+=5) {
    const i=4*(y*w+x)+1
    if(Math.abs(data[i-12]-data[i+12])>22 && Math.abs(data[i-12*w]-data[i+12*w])>22)
      cells[Math.floor(y*3/h)*4+Math.floor(x*4/w)]++
  }
  return cells.filter(n=>n>=3).length
}

// cv::Mat 重载按列输出，R1*R2 将局部 +X 旋到法向。
function candidate(p, eye,q) {
  q.invalid=p?'矩阵异常':'上游空值'
  if(!p || p.length!==16 || !p.every(Number.isFinite)) return null
  const n=new V(p[0],-p[1],-p[2])
  const center=new V(p[12],-p[13],-p[14])
  q.norm=n.length()
  if(Math.abs(n.length()-1)>.01 || !rigid(new Matrix4().fromArray(p)) || p[3] || p[7] || p[11] || p[15]!==1) return null
  n.normalize()
  if(n.dot(eye.clone().sub(center))<0) n.negate()
  const plane=new Plane().setFromNormalAndCoplanarPoint(n,center)
  q.invalid='面距不足'
  q.distance=plane.distanceToPoint(eye)
  if(q.distance>.25)delete q.invalid
  return q.distance>.25 ? {plane,center} : null
}

const scan='请缓慢移动手机，继续扫描桌面'
const degrees=180/Math.PI
const mean=values=>values.reduce((a,v)=>a.add(v),new V()).divideScalar(values.length)
const rms=values=>Math.sqrt(values.reduce((a,v)=>a+v*v,0)/values.length)

function rigid(world) {
  if(!world || !world.elements.every(Number.isFinite) || Math.abs(world.determinant()-1)>.02) return false
  const axes=[0,1,2].map(i=>new V().setFromMatrixColumn(world,i))
  return axes.every((a,i)=>Math.abs(a.lengthSq()-1)<.02 && Math.abs(a.dot(axes[(i+1)%3]))<.02)
}

// 屏幕上的凸多边形与 Canvas 填充使用完全相同的顶点。
function inside(p,outline) {
  const sides=outline.map((a,i)=>{
    const b=outline[(i+1)%outline.length]
    return (b.x-a.x)*(p.y-a.y)-(b.y-a.y)*(p.x-a.x)
  })
  return sides.every(v=>v>=0) || sides.every(v=>v<=0)
}

function median(values) {
  const sorted=[...values].sort((a,b)=>a-b)
  return (sorted[Math.floor((sorted.length-1)/2)]+sorted[Math.floor(sorted.length/2)])/2
}

// 在两次观测的中点比较有符号距离，同时限制中心跨度。
function estimate(window,q) {
  const valid=window.filter(Boolean)
  q.valid=valid.length
  let group=[],best=Infinity
  const latest=window.at(-1)
  for(const seed of valid) {
    let error=0
    const near=valid.filter(v=>{
      const mid=seed.center.clone().lerp(v.center,.5)
      const angle=seed.plane.normal.angleTo(v.plane.normal)*degrees
      const gap=Math.abs(seed.plane.distanceToPoint(mid)-v.plane.distanceToPoint(mid))
      const span=seed.center.distanceTo(v.center)
      if(seed===latest) (q.pairs??=[]).push([angle,gap,span])
      if(angle>6 || gap>.1 || span>1.6)return false
      error+=gap**2+(.01*angle)**2
      return true
    })
    if(near.length>group.length || (near.length===group.length&&error<=best)){
      group=near
      best=error
    }
  }
  q.count=group.length
  q.ratio=group.length/window.length
  if(!latest)return q.invalid
  if(window.length<8)return '窗口未满'
  if(!group.includes(latest))return '最新平面突跳'
  if(group.length<6)return '一致样本不足'
  const ref=new V(...['x','y','z'].map(k=>median(group.map(v=>v.center[k]))))
  const normal=mean(group.map(v=>v.plane.normal)).normalize()
  const shift=median(group.map(v=>v.plane.distanceToPoint(ref)/normal.dot(v.plane.normal)))
  const center=ref.addScaledVector(normal,-shift)
  const plane=new Plane().setFromNormalAndCoplanarPoint(normal,center)
  q.angle=rms(group.map(v=>normal.angleTo(v.plane.normal)*degrees))
  q.offset=rms(group.map(v=>v.plane.distanceToPoint(center)))
  if(q.angle>3)return '角度离散'
  if(q.offset>.05)return '偏移离散'
  q.local=group.filter(v=>v.center.distanceTo(center)<=1).length
  if(q.local<4||latest.center.distanceTo(center)>1||Math.abs(latest.plane.distanceToPoint(center))>.1)return '局部支持不足'
  return {plane,center,group}
}

// 在齐次裁剪空间逐边裁去视锥外的部分，最后再作透视除法。
function visiblePolygon(points,camera) {
  let poly=points.map(p=>new Vector4(p.x,p.y,p.z,1).applyMatrix4(camera.matrixWorldInverse).applyMatrix4(camera.projectionMatrix))
  for(const axis of ['z','x','y'])for(const sign of [-1,1]){
    const next=[]
    for(let i=0;i<poly.length;i++){
      const a=poly[i],b=poly[(i+1)%poly.length]
      const u=a.w+sign*a[axis],v=b.w+sign*b[axis]
      if(u>=0)next.push(a)
      if(u*v<0)next.push(a.clone().lerp(b,u/(u-v)))
    }
    poly=next
  }
  const clamp=x=>Math.min(1,Math.max(-1,x))
  return poly.map(p=>({x:clamp(p.x/p.w),y:clamp(p.y/p.w)}))
}

export function boundary(p,outline,w,h){
  if(!p||!outline?.length)return null
  const d=Math.min(...outline.map((a,i)=>{
    const b=outline[(i+1)%outline.length]
    const dx=(b.x-a.x)*w/2,dy=(b.y-a.y)*h/2
    const x=(p.x-a.x)*w/2,y=(p.y-a.y)*h/2
    const t=Math.max(0,Math.min(1,(x*dx+y*dy)/(dx*dx+dy*dy||1)))
    return Math.hypot(x-t*dx,y-t*dy)
  }))
  return inside(p,outline)?d:-d
}

// 仅平滑预览区域中心，移动幅度大时快速跟随。
export function smooth(previous,current) {
  if(!previous) return current.clone()
  return previous.clone().lerp(current,Math.min(1,.25+4*previous.distanceTo(current)))
}

let serial=0
export class AnchorManager {
  losses=0
  constructor(fast=false) { this.fast=fast; this.reset() }

  clearSurface() {
    this.surface=this.filtered=this.preview=null
    this.window=[]
    this.quality={}
    this.message=''
  }

  reset() {
    this.clearSurface()
    this.anchor=this.last=null
    this.streak=this.cells=this.step=this.angle=this.weak=0
    this.state='初始化'
    this.reason='等待位姿'
  }

  lose(reason='位姿中断') {
    const lost=!!this.last || this.state==='跟踪丢失'
    if(this.last && this.state!=='跟踪丢失') this.losses++
    this.reset()
    this.reason=reason
    if(lost) this.state='跟踪丢失'
  }

  update(world,cells,findPlane,invalid=false) {
    this.preview=null
    this.sampled=false
    this.jump=null
    if(!rigid(world))
      return this.lose(world||invalid?'非法位姿矩阵':'上游空位姿')
    const eye=position(world)
    if(this.last) {
      this.step=eye.distanceTo(position(this.last))
      this.angle=rotation(world).angleTo(rotation(this.last))
      if(this.step>1 || this.angle>.35){
        this.jump={step:this.step,angle:this.angle}
        return this.lose('位姿突跳')
      }
    }
    this.cells=cells
    this.last=world.clone()
    if(!Number.isFinite(cells) || cells<4) {
      const quality=this.quality
      this.clearSurface()
      if(this.anchor) this.quality=quality
      this.streak=0
      this.state='质量波动'
      this.reason='纹理不足'
      if(++this.weak>=3) this.lose('持续弱纹理')
      return
    }
    this.weak=0
    this.streak++
    if(this.anchor) {
      if(this.streak>=3) {
        this.state='已锚定'
        this.reason='连续位姿有效'
      }
      return
    }
    if(this.fast?(!this.surface||this.streak-this.sampleFrame>=3):this.streak%3===0) {
      this.sampleFrame=this.streak
      this.sampled=true
      this.quality={}
      this.window.push(candidate(findPlane?.(),eye,this.quality))
      if(this.window.length>8) this.window.shift()
      this.quality.total=this.window.length
      const result=estimate(this.window,this.quality)
      this.sampleReason=typeof result==='string'?result:'通过'
      if(typeof result==='string') {
        this.surface=this.filtered=this.preview=null
        this.reason=result
        this.message=''
      } else {
        this.surface=result
        this.filtered=result.plane.projectPoint(smooth(this.filtered,result.center),new V())
      }
    }
    if(this.streak>=12) this.state='扫描中'
  }

  hit(ndc,camera) {
    const reject=(reason,value)=>{
      if(value!==undefined)this.quality.rejected=value
      return {reason}
    }
    if(!ndc || !(Math.abs(ndc.x)<=1 && Math.abs(ndc.y)<=1)) return reject('画面外')
    const {plane,center,group}=this.surface
    const eye=position(this.last)
    const ray=new Ray(eye,new V(ndc.x,ndc.y,.5).unproject(camera).sub(eye).normalize())
    const distances=[]
    for(const p of [plane,...group.map(v=>v.plane)]) {
      const cosine=-ray.direction.dot(p.normal)
      if(cosine<.2)return reject(cosine<=0?'反向':'掠射',cosine)
      if(p.distanceToPoint(eye)<=.25)return reject('面距不足',p.distanceToPoint(eye))
      const t=ray.distanceToPlane(p)
      if(!(t>=.5 && t<=100)) return reject('距离异常',t)
      distances.push(t)
    }
    const point=ray.at(distances[0],new V())
    if(point.distanceTo(center)>.85) return reject('远离候选中心')
    const jitter=rms(distances.slice(1).map(t=>t-distances[0]))
    if(jitter>.08) return {...reject('交点波动过大',jitter),jitter}
    // 底面外接圆须落在最近观测及至少四个局部支持圆内。
    const supported=v=>point.distanceTo(v.center)+size/Math.sqrt(2)<=1.6
    if(!supported(this.window.at(-1))||group.filter(supported).length<4)return reject('底面支持不足')
    return {point,jitter}
  }

  prepare(camera,w=640,h=640) {
    this.preview=null
    if(!this.surface || this.anchor || this.streak<12) return
    this.state='扫描中'
    const center=this.filtered
    const orientation=new Quaternion().setFromUnitVectors(new V(0,1,0),this.surface.plane.normal)
    const projected=center.clone().project(camera)
    this.quality.ndc=projected.toArray()
    const off=Math.max(Math.abs(projected.x),Math.abs(projected.y),Math.abs(projected.z))>1
    if(!off){
      const first=this.hit(projected,camera)
      this.quality.jitter=first.jitter
      if(first.reason){
        this.reason=first.reason
        this.message=''
        return
      }
    }
    let failure
    for(const radius of [.65,.4,.22]){
      const ring=Array.from({length:32},(_,i)=>{
        const a=i*Math.PI/16
        return new V(radius*Math.cos(a),0,radius*Math.sin(a)).applyQuaternion(orientation).add(center)
      })
      const outline=visiblePolygon(ring,camera)
      const middle={x:0,y:0}
      for(const p of outline){middle.x+=p.x/outline.length;middle.y+=p.y/outline.length}
      const area=Math.abs(outline.reduce((sum,a,i)=>{
        const b=outline[(i+1)%outline.length]
        return sum+a.x*b.y-b.x*a.y
      },0))*w*h/8
      this.quality.area=area
      this.quality.inradius=boundary(middle,outline,w,h)
      if(area<96 || this.quality.inradius<3){
        failure??=off?'中心不可见':'可点面积不足'
        continue
      }
      const invalid=[middle,...outline].map(p=>this.hit(p,camera)).find(v=>v.reason)
      if(invalid){failure??=invalid.reason;continue}
      this.preview={center,radius,orientation,outline}
      this.state='可放置'
      if(this.message===scan)this.message=''
      this.reason='通过'
      return
    }
    this.reason=failure
    this.message=''
  }

  place(ndc,camera) {
    if(this.anchor) return
    if(this.state!=='可放置' || !this.preview) {
      this.message=scan
      return
    }
    const {outline,orientation}=this.preview
    const {point,jitter,reason}=this.hit(ndc,camera)
    if(reason || !inside(ndc,outline)) {
      this.reason=reason || '高亮范围外'
      this.message='请点击高亮区域'
      return
    }
    this.quality.jitter=jitter
    const matrix=new Matrix4().makeRotationFromQuaternion(orientation).setPosition(point)
    this.anchor=Object.freeze({
      id:'a'+(++serial),modelId:'orange-cube',placedAt:new Date().toISOString(),
      mode:'地图候选面',quality:Object.freeze({...this.quality}),world:Object.freeze(matrix.toArray())
    })
    this.preview=null
    this.message=''
    this.reason='通过'
    this.state='已锚定'
    return this.anchor
  }
}

export const limits={
  cells:4,step:1,rotation:.35,normError:.01,minDistance:.25,window:8,support:6,
  pairDegrees:6,pairOffset:.1,span:1.6,rmsDegrees:3,rmsOffset:.05,
  localCount:4,localRadius:1,cosine:.2,range:[.5,100],jitter:.08,area:96,inradius:3,timeoutMs:750
}
