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

const scan='请缓慢移动手机，继续扫描桌面'
const degrees=180/Math.PI
const mean=values=>values.reduce((a,v)=>a.add(v),new V()).divideScalar(values.length)
const rms=values=>Math.sqrt(values.reduce((a,v)=>a+v*v,0)/values.length)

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

function median(values) {
  const sorted=[...values].sort((a,b)=>a-b)
  return (sorted[Math.floor((sorted.length-1)/2)]+sorted[Math.floor(sorted.length/2)])/2
}

// 根据法向、局部偏移与观察射线比较，不以桌面内的切向移动判定换面。
function matches(a,b,eye,options) {
  const n=a.plane.normal
  const sign=Math.sign(n.dot(b.plane.normal))
  const angle=Math.acos(Math.min(1,Math.abs(n.dot(b.plane.normal))))*degrees
  if(angle>options.pairDegrees)return false
  const mid=a.center.clone().lerp(b.center,.5)
  if(Math.abs(a.plane.distanceToPoint(mid)-sign*b.plane.distanceToPoint(mid))>.1)return false
  const ray=new Ray(eye,mid.sub(eye).normalize())
  const da=ray.distanceToPlane(a.plane),db=ray.distanceToPlane(b.plane)
  return da!==null&&db!==null&&Math.abs(da-db)<=options.pairHit
}

function estimate(window,latest,eye,q,options,previous) {
  const valid=window.map(v=>v.sample).filter(Boolean)
  q.valid=valid.length
  if(!latest)return q.invalid
  const supportsLatest=v=>v.center.distanceTo(latest.center)<=2.2&&matches(latest,v,eye,options)
  const local=valid.filter(supportsLatest)
  // 要求每对一致，防止中间样本将两个不同平面串联。
  const group=[latest]
  for(const v of local.toReversed()){
    if(v!==latest&&group.every(other=>matches(other,v,eye,options)))group.push(v)
  }
  q.count=group.length
  q.ratio=group.length/window.length
  // 两组轮流出现时，不把仅领先一票的候选面开放给用户点击。
  const others=valid.filter(v=>!group.includes(v))
  if(others.length>=group.length-1&&others.some((a,i)=>others.slice(i+1).some(b=>matches(a,b,eye,options))))
    return '存在竞争平面'
  const confirmed=group.length>=options.support&&q.ratio>=options.support/options.window
  const maintaining=previous&&group.length>=2&&matches(previous,latest,eye,options)
  if(!confirmed&&maintaining){
    // 保持已确认平面需要当前同面支持。旧样本仅补足统计，不替代最新观测。
    for(const v of previous.group){
      if(group.length>=options.support)break
      if(!group.includes(v)&&latest.time-v.time<=options.holdMs&&supportsLatest(v)&&group.every(other=>matches(other,v,eye,options)))
        group.push(v)
    }
  }
  if(!confirmed&&(!maintaining||group.length<options.support))return '一致样本不足'
  q.used=group.length
  const ref=new V(...['x','y','z'].map(k=>median(group.map(v=>v.center[k]))))
  const supportPlanes=group.map(v=>{
    const plane=v.plane.clone()
    return plane.normal.dot(latest.plane.normal)<0?plane.negate():plane
  })
  const normal=mean(supportPlanes.map(p=>p.normal)).normalize()
  const shift=median(group.map(v=>v.plane.distanceToPoint(ref)/normal.dot(v.plane.normal)))
  const center=ref.addScaledVector(normal,-shift)
  const plane=new Plane().setFromNormalAndCoplanarPoint(normal,center)
  q.angle=rms(supportPlanes.map(p=>normal.angleTo(p.normal)*degrees))
  q.offset=rms(group.map(v=>v.plane.distanceToPoint(center)))
  if(q.angle>3)return '角度离散'
  if(q.offset>.05)return '偏移离散'
  return {plane,center,group,supportPlanes}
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

// 正向分母固定符号时，线性分式在凸多边形内的极值位于顶点。
// 用各观测的最大交点偏差合成 RMS 上界，再保留安全的局部区域。
function clipJitter(points,eye,planes,limit) {
  if(!points.length||!planes.length)return points
  function bound(poly){
    const length=Math.max(...poly.map(p=>p.distanceTo(eye)))
    return length*rms(planes.map(p=>{
      const distance=p.distanceToPoint(eye)
      return Math.max(...poly.map(x=>{
        const residual=p.distanceToPoint(x)
        return Math.abs(residual)/(distance-residual)
      }))
    }))
  }
  if(bound(points)<=limit)return points
  const middle=mean(points)
  const centers=[middle,...points.map(p=>middle.clone().lerp(p,.65))]
  const center=centers.reduce((a,b)=>bound([a])<=bound([b])?a:b)
  if(bound([center])>=limit)return []
  let low=0,high=1,result=[]
  for(let i=0;i<7;i++){
    const radius=(low+high)/2
    const subset=points.map(p=>center.clone().lerp(p,radius))
    if(bound(subset)<=limit){low=radius;result=subset}
    else high=radius
  }
  return result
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

function smooth(previous,current,alpha) {
  if(!previous)return current
  const n=previous.plane.normal.clone()
  if(n.dot(current.plane.normal)<0)n.negate()
  const normal=n.lerp(current.plane.normal,alpha).normalize()
  const center=previous.center.clone().lerp(current.center,alpha)
  return {...current,center,plane:new Plane().setFromNormalAndCoplanarPoint(normal,center)}
}

let serial=0
export const States=Object.freeze({
  INITIALIZING:'初始化',SCANNING:'扫描中',CANDIDATE:'发现候选面',STABLE:'可放置',
  DEGRADED:'重新确认',ANCHORED:'已锚定',LOST:'跟踪丢失'
})
const S=States
export const limits=Object.freeze({
  cells:4,step:1,rotation:.35,window:5,support:3,pairDegrees:8,pairHit:.15,
  poseFrames:8,sampleMs:33,windowMs:700,holdMs:250,freshMs:180,
  cosine:.2,range:[.5,100],jitter:.08,area:220,inradius:7,timeoutMs:750
})

export class AnchorManager {
  losses=0
  constructor(options={}) { this.options={...limits,...options}; this.reset() }

  clearSurface() {
    this.surface=this.filtered=this.preview=this.provisional=null
    this.window=[]
    this.quality={}
    this.message=''
    this.sampleTime=this.supportTime=-Infinity
    this.supported=false
  }

  reset() {
    this.clearSurface()
    this.anchor=this.last=null
    this.streak=this.cells=this.step=this.angle=this.weak=0
    this.lastTime=null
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

  update(world,cells,findPlane,invalid=false,now=performance.now()) {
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
      if(this.step>1 || this.angle>.35){
        this.jump={step:this.step,angle:this.angle}
        return this.lose('位姿突跳')
      }
    }
    this.cells=cells
    this.last=world.clone()
    this.lastTime=now
    if(!Number.isFinite(cells) || cells<4) {
      const quality=this.quality
      this.clearSurface()
      if(this.anchor) this.quality=quality
      this.streak=0
      this.state=S.DEGRADED
      this.reason='纹理不足'
      if(++this.weak>=3) this.lose('持续弱纹理')
      return
    }
    this.weak=0
    this.streak++
    if(this.anchor) {
      if(this.streak>=3) {
        this.state=S.ANCHORED
        this.reason='连续位姿有效'
      }
      return
    }
    if(this.streak<3&&this.state===S.LOST)return
    this.state=this.streak<3?S.INITIALIZING:S.SCANNING
    const o=this.options
    if(now-this.supportTime>o.holdMs)this.surface=this.filtered=null
    if(now-this.sampleTime>o.freshMs)this.provisional=null
    if(this.streak<3 || now-this.sampleTime<o.sampleMs)return
    this.sampleTime=now
    this.sampled=true
    this.quality={}
    const sample=candidate(findPlane?.(),eye,this.quality)
    if(sample)sample.time=now
    this.provisional=sample
    this.window=this.window.filter(v=>now-v.time<=o.windowMs).slice(1-o.window)
    this.window.push({time:now,sample})
    this.quality.total=this.window.length
    const result=estimate(this.window,sample,eye,this.quality,o,this.surface)
    this.supported=typeof result!=='string'
    if(!this.supported){
      this.reason=this.sampleReason=result
      return
    }
    const previous=this.surface&&matches(this.surface,result,eye,o)?this.surface:null
    const alpha=1-Math.exp(-(now-this.supportTime)/85)
    this.surface=smooth(previous,result,alpha)
    this.filtered=this.surface.center
    this.supportTime=now
    this.sampleReason='通过'
  }

  hit(ndc,camera) {
    const reject=(reason,value)=>{
      if(value!==undefined)this.quality.rejected=value
      return {reason}
    }
    if(!ndc || !(Math.abs(ndc.x)<=1 && Math.abs(ndc.y)<=1)) return reject('画面外')
    const {plane,center,group,supportPlanes}=this.surface
    const eye=position(this.last)
    const ray=new Ray(eye,new V(ndc.x,ndc.y,.5).unproject(camera).sub(eye).normalize())
    const distances=[]
    for(const p of [plane,...supportPlanes]) {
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
    if(!supported(group[0])||group.filter(supported).length<3)return reject('底面支持不足')
    return {point,jitter}
  }

  prepare(camera,w=640,h=640) {
    this.preview=null
    if(this.anchor || this.streak<3)return
    const surface=this.surface??this.provisional
    if(!surface)return
    const {center,plane,group,supportPlanes=[]}=surface
    const o=this.options
    const ready=group&&this.supported&&this.lastTime-this.supportTime<=o.freshMs
    const state=group&&!ready?S.DEGRADED:ready&&this.streak>=o.poseFrames?S.STABLE:S.CANDIDATE
    const orientation=new Quaternion().setFromUnitVectors(new V(0,1,0),plane.normal)
    const ring=Array.from({length:24},(_,i)=>{
      const a=i*Math.PI/12
      return new V(.65*Math.cos(a),0,.65*Math.sin(a)).applyQuaternion(orientation).add(center)
    })
    const eye=position(this.last)
    const length=Math.max(...ring.map(p=>p.distanceTo(eye)))
    const axis=center.clone().sub(eye).normalize()
    let points=ring
    for(const p of [plane,...supportPlanes]){
      const distance=p.distanceToPoint(eye)
      const forward=x=>distance-p.distanceToPoint(x)
      if(distance<=.25){points=[];break}
      const cosine=Math.max(o.cosine,distance/o.range[1])
      if(points.some(x=>forward(x)<length*cosine))points=clipIncidence(points,p,eye,cosine)
      points=clip(points,x=>distance*axis.dot(x.clone().sub(eye))-o.range[0]*forward(x))
    }
    const viewPassed=points.length>0
    if(group){
      const nearest=group.slice(1).sort((a,b)=>a.center.distanceToSquared(center)-b.center.distanceToSquared(center))
      for(const v of [group[0],...nearest.slice(0,2)]){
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
    const supportPassed=points.length>0
    points=clipJitter(points,eye,supportPlanes,o.jitter)
    const outline=visiblePolygon(points,camera)
    const middle={x:0,y:0}
    for(const p of outline){middle.x+=p.x/outline.length;middle.y+=p.y/outline.length}
    const area=Math.abs(outline.reduce((sum,a,i)=>{
      const b=outline[(i+1)%outline.length]
      return sum+a.x*b.y-b.x*a.y
    },0))*w*h/8
    this.quality.area=area
    this.quality.inradius=boundary(middle,outline,w,h)
    if(!(area>=o.area&&this.quality.inradius>=o.inradius)){
      this.reason=!viewPassed?'视角或距离不足':!supportPassed?'底面支持不足':
        !points.length?'交点波动过大':!outline.length?'候选面不可见':'可点面积不足'
      this.state=state===S.STABLE?S.CANDIDATE:state
      return
    }
    this.preview={center,orientation,outline,ready:state===S.STABLE,width:w,height:h}
    this.state=state
    if(this.preview.ready){
      if(this.message===scan)this.message=''
      this.reason='通过'
    }
  }

  place(ndc,camera,now=this.lastTime) {
    if(this.anchor) return
    if(now-this.lastTime>limits.timeoutMs)return this.lose('采样超时')
    if(!this.preview?.ready || now-this.supportTime>this.options.freshMs) {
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
    this.state=S.ANCHORED
    return this.anchor
  }
}
