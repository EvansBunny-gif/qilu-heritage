import {Matrix4, Vector3, Quaternion, Plane, Ray} from 'three'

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
function candidate(p, eye) {
  if(!p || p.length!==16 || !p.every(Number.isFinite)) return null
  const n=new V(p[0],-p[1],-p[2])
  const center=new V(p[12],-p[13],-p[14])
  if(Math.abs(n.length()-1)>.01) return null
  n.normalize()
  if(n.dot(eye.clone().sub(center))<0) n.negate()
  const plane=new Plane().setFromNormalAndCoplanarPoint(n,center)
  return plane.distanceToPoint(eye)>.25 ? {plane,center} : null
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

function consistent(a,b) {
  return a.plane.normal.dot(b.plane.normal)>=Math.cos(6/degrees) &&
    a.center.distanceTo(b.center)<=.8 &&
    Math.abs(a.plane.distanceToPoint(b.center))<=.1 &&
    Math.abs(b.plane.distanceToPoint(a.center))<=.1
}

// 以支持样本最多的观测为种子。空观测也占窗口位置。
function estimate(window,q) {
  const valid=window.filter(Boolean)
  q.valid=valid.length
  let group=[]
  for(const seed of valid) {
    const near=valid.filter(v=>consistent(seed,v))
    if(near.length>=group.length) group=near
  }
  q.count=group.length
  q.ratio=group.length/window.length
  if(!window.at(-1)) return '缺面、异常法向或过近'
  if(!group.includes(window.at(-1))) return '最新平面突跳'
  if(window.length<8 || q.ratio<.75) return '一致样本不足'
  const normal=mean(group.map(v=>v.plane.normal)).normalize()
  const center=mean(group.map(v=>v.center))
  const plane=new Plane().setFromNormalAndCoplanarPoint(normal,center)
  q.angle=rms(group.map(v=>normal.angleTo(v.plane.normal)*degrees))
  q.offset=rms(group.map(v=>v.plane.distanceToPoint(center)))
  if(q.angle>3 || q.offset>.05) return '角度或偏移离散'
  return {plane,center,group}
}

// 仅平滑预览区域中心，移动幅度大时快速跟随。
export function smooth(previous,current) {
  if(!previous) return current.clone()
  return previous.clone().lerp(current,Math.min(1,.25+4*previous.distanceTo(current)))
}

let serial=0
export class AnchorManager {
  losses=0
  constructor() { this.reset() }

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

  update(world,cells,findPlane) {
    this.preview=null
    if(!rigid(world))
      return this.lose()
    const eye=position(world)
    if(this.last) {
      this.step=eye.distanceTo(position(this.last))
      this.angle=rotation(world).angleTo(rotation(this.last))
      if(this.step>1 || this.angle>.35) return this.lose('位姿突跳')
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
    if(this.streak%3===0) {
      this.window.push(candidate(findPlane?.(),eye))
      if(this.window.length>8) this.window.shift()
      this.quality={total:this.window.length}
      const result=estimate(this.window,this.quality)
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
    const reject=reason=>({reason})
    if(!ndc || !(Math.abs(ndc.x)<=1 && Math.abs(ndc.y)<=1)) return reject('画面外')
    const {plane,center,group}=this.surface
    const eye=position(this.last)
    const ray=new Ray(eye,new V(ndc.x,ndc.y,.5).unproject(camera).sub(eye).normalize())
    const distances=[]
    for(const p of [plane,...group.map(v=>v.plane)]) {
      if(ray.direction.dot(p.normal)>-.2 || p.distanceToPoint(eye)<=.25) return reject('反向、掠射或过近')
      const t=ray.distanceToPlane(p)
      if(!(t>=.5 && t<=100)) return reject('距离异常')
      distances.push(t)
    }
    const point=ray.at(distances[0],new V())
    if(point.distanceTo(center)>.85) return reject('远离候选中心')
    const jitter=rms(distances.slice(1).map(t=>t-distances[0]))
    if(jitter>.08) return {reason:'交点波动过大',jitter}
    return {point,jitter}
  }

  // 每帧用当前相机重新验证圆心和周界。点击时再精确复核触点。
  prepare(camera) {
    this.preview=null
    if(!this.surface || this.anchor || this.streak<12) return
    this.state='扫描中'
    const center=this.filtered
    const check=p=>{
      const projected=p.clone().project(camera)
      return Math.abs(projected.z)<=1 ? this.hit(projected,camera) : {reason:'超出裁剪范围'}
    }
    const result=check(center)
    this.quality.jitter=result.jitter
    if(result.reason) {
      this.message=''
      this.reason=result.reason
      return
    }
    const orientation=new Quaternion().setFromUnitVectors(new V(0,1,0),this.surface.plane.normal)
    for(const radius of [.65,.4,.22]) {
      const outline=[]
      for(let i=0;i<32;i++) {
        const a=i*Math.PI/16
        const p=new V(radius*Math.cos(a),0,radius*Math.sin(a)).applyQuaternion(orientation).add(center)
        const sample=check(p)
        if(sample.reason) {
          if(sample.jitter!==undefined) this.quality.jitter=sample.jitter
          this.reason=sample.reason
          break
        }
        outline.push(p.project(camera))
      }
      if(outline.length===32) {
        this.preview={center,radius,orientation,outline}
        this.state='可放置'
        if(this.message===scan) this.message=''
        if(!this.message) this.reason='通过'
        return
      }
    }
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
