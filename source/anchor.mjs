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
export function candidate(p, eye,q) {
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

const scan='请带入桌沿并缓慢左右移动，继续扫描桌面'
const degrees=180/Math.PI

function rigid(world) {
  if(!world || !world.elements.every(Number.isFinite) || Math.abs(world.determinant()-1)>.02) return false
  const e=world.elements
  if(e[3]||e[7]||e[11]||e[15]!==1)return false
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

// 只在扫描时比较最近两次有效观测。中间空帧不投票，异面会替换上一份观测。
function estimate(a,b,eye,q,o) {
  if(!a || a.center.distanceTo(b.center)>2.2)return null
  const center=a.center.clone().lerp(b.center,.5)
  const n=a.plane.normal.clone()
  if(n.dot(b.plane.normal)<0)n.negate()
  q.angle=n.angleTo(b.plane.normal)*degrees
  const ray=new Ray(eye,center.clone().sub(eye).normalize())
  const da=ray.distanceToPlane(a.plane),db=ray.distanceToPlane(b.plane)
  if(da===null||db===null)return null
  q.offset=Math.abs(da-db)
  if(q.angle>o.pairDegrees || q.offset>.16)return null
  const normal=n.add(b.plane.normal).normalize()
  const plane=new Plane().setFromNormalAndCoplanarPoint(normal,center)
  return {plane,center,group:[a,b]}
}

// 在同一世界平面内用线性约束逐边裁剪凸多边形。
function clip(points,distance) {
  const next=[]
  for(let i=0;i<points.length;i++){
    const a=points[i],b=points[(i+1)%points.length]
    const u=distance(a),v=distance(b)
    if(u>=0)next.push(a)
    if(u*v<0)next.push(a.clone().lerp(b,u/(u-v)))
  }
  return next
}

function clipIncidence(points,plane,eye,cosine) {
  if(cosine>=1)return []
  const orientation=new Quaternion().setFromUnitVectors(new V(0,1,0),plane.normal)
  const slope=Math.sqrt(1-cosine*cosine)/cosine*Math.cos(Math.PI/12)
  // 内接十二边形逼近入射锥，允许保留局部通过的区域。
  for(let i=0;i<12;i++){
    const angle=i*Math.PI/6
    const tangent=new V(Math.cos(angle),0,Math.sin(angle)).applyQuaternion(orientation)
    const edge=plane.normal.clone().multiplyScalar(slope).add(tangent)
    points=clip(points,x=>edge.dot(eye.clone().sub(x)))
  }
  return points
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

function lock(surface,time) {
  surface.support?.forEach(p=>Object.freeze(p))
  if(surface.support)Object.freeze(surface.support)
  for(const v of [surface,...surface.group]){
    Object.freeze(v.center)
    Object.freeze(v.plane.normal)
    Object.freeze(v.plane)
    if(v!==surface)Object.freeze(v)
  }
  Object.freeze(surface.group)
  return Object.freeze({...surface,id:++planeSerial,lockedAt:time})
}

let serial=0,planeSerial=0
export const States=Object.freeze({
  INITIALIZING:'初始化',SCANNING:'扫描中',CANDIDATE:'发现候选面',STABLE:'可放置',
  DEGRADED:'暂不可放置',ANCHORED:'已锚定',LOST:'跟踪丢失'
})
const S=States
export const limits=Object.freeze({
  cells:4,step:1,rotation:.35,pairDegrees:12,
  sampleMs:33,windowMs:700,cosine:.15,range:[.5,100],area:120,inradius:4,timeoutMs:750,
  weakGraceMs:250,recoveryMs:120
})
export const hybridDelayMs=1500

export class AnchorManager {
  losses=0
  constructor(options={}) { this.options={...limits,...options}; this.reset() }

  clearSurface() {
    this.surface=this.pending=this.preview=this.provisional=null
    this.visualSurface=this.visualPreview=null
    this.quality={}
    this.message=''
    this.sampleTime=-Infinity
    this.sampleReason=''
  }

  reset() {
    this.clearSurface()
    this.anchor=this.last=null
    this.streak=this.cells=this.step=this.angle=0
    this.lastTime=null
    this.scanStart=this.scanOrigin=null
    this.alvaTime=-Infinity
    this.weakSince=this.recoverSince=null
    this.limited=false
    this.state=S.INITIALIZING
    this.reason='等待位姿'
  }

  lose(reason='位姿中断') {
    const lost=!!this.last || this.state===S.LOST
    if(this.last && this.state!==S.LOST) this.losses++
    this.reset()
    this.reason=reason
    if(lost) this.state=S.LOST
  }

  update(world,cells,findPlane,invalid=false,now=performance.now(),detectVisual,up) {
    this.preview=null
    this.sampled=false
    this.jump=null
    if(!rigid(world))
      return this.lose(world||invalid?'非法位姿矩阵':'上游空位姿')
    if(this.lastTime!==null&&now-this.lastTime>limits.timeoutMs)this.lose('采样超时')
    const eye=position(world)
    if(this.last) {
      this.step=eye.distanceTo(position(this.last))
      this.angle=rotation(world).angleTo(rotation(this.last))
      if(this.step>limits.step || this.angle>limits.rotation){
        this.jump={step:this.step,angle:this.angle}
        return this.lose('位姿突跳')
      }
    }
    this.cells=cells
    this.last=world.clone()
    this.lastTime=now
    if(up===null){
      this.pending=this.provisional=this.visualSurface=this.visualPreview=null
    }
    const floor=this.surface?.textureBaseline??limits.cells
    const weak=!Number.isFinite(cells)||cells<floor
    if(weak){
      this.weakSince??=now
      this.recoverSince=null
      if(this.surface&&now-this.weakSince>=limits.weakGraceMs)this.limited=true
    }else{
      this.weakSince=null
      this.recoverSince??=now
      if(now-this.recoverSince>=limits.recoveryMs)this.limited=false
    }
    this.streak++
    if(this.limited){
      this.state=S.DEGRADED
      this.reason='跟踪质量暂低，请放慢移动'
      return
    }
    if(this.anchor) {
      if(this.streak>=3) {
        this.state=S.ANCHORED
        this.reason='连续位姿有效'
      }
      return
    }
    if(this.surface)return
    this.scanStart??=now
    this.scanOrigin??=eye.clone()
    if(this.streak<3)return
    this.state=S.SCANNING
    const o=this.options
    if(now-this.sampleTime<o.sampleMs)return
    this.sampleTime=now
    this.sampled=true
    this.quality={}
    this.visualSurface=detectVisual?.()??null
    this.visualPreview=this.visualSurface?null:detectVisual?.preview??null
    if(this.provisional&&now-this.provisional.time>o.windowMs)this.provisional=null
    this.pending=null
    if(!findPlane)return this.sampleResult('等待多帧桌面观测')
    if(now-this.scanStart<(o.fallbackMs??0))return this.sampleResult('备用检测未到触发时间')
    if(up===null){
      this.provisional=null
      return this.sampleResult('等待可信重力方向')
    }
    if(weak)return this.sampleResult('全局纹理评分偏低')
    if(now-this.alvaTime<(o.alvaSampleMs??0))return this.sampleResult('备用检测限频等待')
    this.alvaTime=now
    const sample=candidate(findPlane(),eye,this.quality)
    if(!sample)return this.sampleResult(this.quality.invalid)
    if(up&&Math.abs(sample.plane.normal.dot(up))<.94){
      this.provisional=null
      return this.sampleResult('候选面倾角超限')
    }
    if(o.requireParallax&&sample.center.clone().sub(eye).angleTo(sample.center.clone().sub(this.scanOrigin))<.01){
      this.provisional=null
      return this.sampleResult('候选面平移视差不足')
    }
    sample.time=now
    sample.source='alva'
    this.pending=estimate(this.provisional,sample,eye,this.quality,o)
    if(this.pending)this.pending.source='alva'
    this.provisional=sample
    this.sampleResult(this.pending?'通过':'等待同面观测')
  }

  sampleResult(reason) {
    this.reason=this.sampleReason=reason
  }

  hit(ndc,camera) {
    if(!ndc || !(Math.abs(ndc.x)<=1 && Math.abs(ndc.y)<=1))return {reason:'画面外'}
    const {plane,group}=this.surface
    const eye=position(this.last)
    const ray=new Ray(eye,new V(ndc.x,ndc.y,.5).unproject(camera).sub(eye).normalize())
    const {cosine,range}=this.options
    const t=ray.distanceToPlane(plane)
    if(-ray.direction.dot(plane.normal)<cosine || !(t>=range[0]&&t<=range[1]))return {reason:'视角或距离不足'}
    const point=ray.at(t,new V())
    if(group.some(v=>point.distanceTo(v.center)+size/Math.sqrt(2)>1.6))
      return {reason:'底面支持不足'}
    return {point}
  }

  prepare(camera,w=640,h=640) {
    this.preview=null
    if(this.anchor || !this.streak || this.limited)return
    const surfaces=this.surface?[this.surface]:[this.visualSurface,this.pending,this.visualPreview,this.provisional]
    for(const surface of surfaces){
      if(!surface)continue
      this.projectSurface(surface,camera,w,h)
      if(this.preview)return
    }
  }

  projectSurface(surface,camera,w,h) {
    const {center,plane,group}=surface
    const o=this.options
    const orientation=new Quaternion().setFromUnitVectors(new V(0,1,0),plane.normal)
    const radius=group?1.6-size/Math.sqrt(2):.65
    const ring=Array.from({length:24},(_,i)=>{
      const a=i*Math.PI/12
      return new V(radius*Math.cos(a),0,radius*Math.sin(a)).applyQuaternion(orientation).add(center)
    })
    const eye=position(this.last)
    const length=Math.max(...ring.map(p=>p.distanceTo(eye)))
    const axis=center.clone().sub(eye).normalize()
    let points=ring
    const distance=plane.distanceToPoint(eye)
    const cosine=Math.max(o.cosine,distance/o.range[1])
    if(distance<=.25)points=[]
    else {
      if(points.some(x=>distance-plane.distanceToPoint(x)<length*cosine))
        points=clipIncidence(points,plane,eye,cosine)
      points=clip(points,x=>axis.dot(x.clone().sub(eye))-o.range[0])
    }
    const viewPassed=points.length>0
    if(surface.support){
      for(let i=0;i<surface.support.length;i++){
        const a=surface.support[i],b=surface.support[(i+1)%surface.support.length]
        const inward=new V().crossVectors(plane.normal,b.clone().sub(a)).normalize()
        points=clip(points,x=>inward.dot(x.clone().sub(a))-size/Math.sqrt(2))
      }
    }else if(group){
      for(const v of group){
        const extent=1.6-size/Math.sqrt(2)
        const support=plane.projectPoint(v.center,new V())
        const radius=Math.sqrt(Math.max(0,extent**2-plane.distanceToPoint(v.center)**2))
        for(let i=0;i<12;i++){
          const a=i*Math.PI/6
          const n=new V(Math.cos(a),0,Math.sin(a)).applyQuaternion(orientation)
          points=clip(points,x=>radius*Math.cos(Math.PI/12)-n.dot(x.clone().sub(support)))
        }
      }
    }
    const outline=visiblePolygon(points,camera)
    const middle={x:0,y:0}
    for(const p of outline){middle.x+=p.x/outline.length;middle.y+=p.y/outline.length}
    const area=Math.abs(outline.reduce((sum,a,i)=>{
      const b=outline[(i+1)%outline.length]
      return sum+a.x*b.y-b.x*a.y
    },0))*w*h/8
    this.quality.area=area
    this.quality.inradius=boundary(middle,outline,w,h)
    if(!(area>=(this.surface?40:o.area)&&this.quality.inradius>=(this.surface?2:o.inradius))){
      this.reason=!viewPassed?'视角或距离不足':!points.length?'底面支持不足':!outline.length?'候选面不可见':'可点面积不足'
      this.state=this.surface?S.DEGRADED:S.CANDIDATE
      return
    }
    if(!this.surface&&group&&surface.confirmed!==false){
      // 视觉路径已独立验证局部特征。全局评分只衡量相对锁面时的下降。
      if(surface.source==='visual')surface.textureBaseline=Math.min(this.cells,limits.cells)
      this.surface=lock(surface,this.lastTime)
      this.quality.source=surface.source
      this.weakSince=null
      this.pending=this.provisional=this.visualSurface=this.visualPreview=null
    }
    this.preview={center,orientation,outline,ready:!!this.surface,width:w,height:h}
    this.state=this.surface?S.STABLE:S.CANDIDATE
    if(this.preview.ready){
      if(this.message===scan)this.message=''
      this.reason='通过'
    }
  }

  place(ndc,camera,now=this.lastTime) {
    if(this.anchor) return
    if(now-this.lastTime>limits.timeoutMs)return this.lose('采样超时')
    if(!this.preview?.ready) {
      this.message=this.surface?'':scan
      return
    }
    const {outline,orientation}=this.preview
    const {point,reason}=this.hit(ndc,camera)
    if(reason || !inside(ndc,outline)) {
      this.reason=reason || '高亮范围外'
      this.message='请点击高亮区域'
      return
    }
    const matrix=new Matrix4().makeRotationFromQuaternion(orientation).setPosition(point)
    this.anchor=Object.freeze({
      id:'a'+(++serial),modelId:'orange-cube',placedAt:new Date().toISOString(),
      mode:'地图候选面',quality:Object.freeze({...this.quality,source:this.surface.source}),world:Object.freeze(matrix.toArray())
    })
    this.preview=null
    this.message=''
    this.reason='通过'
    this.state=S.ANCHORED
    return this.anchor
  }
}
