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

function triangulate(a,b) {
  const offset=b.origin.clone().sub(a.origin)
  const cos=a.direction.dot(b.direction)
  if(offset.length()<.08 || Math.abs(cos)>Math.cos(Math.PI/45)) return null
  const u=offset.dot(a.direction), v=offset.dot(b.direction)
  const t=(u-cos*v)/(1-cos*cos), s=cos*t-v
  if(Math.min(t,s)<.5 || Math.max(t,s)>100) return null
  const x=a.at(t,new V()), y=b.at(s,new V())
  return x.distanceTo(y)<=.035*Math.min(t,s) ? x.lerp(y,.5) : null
}

let serial=0
export class AnchorManager {
  losses=0
  state='初始化'
  forcePoint=false
  constructor() { this.reset() }

  reset() {
    this.anchor=this.first=this.last=this.reference=this.surface=null
    this.streak=this.samples=this.cells=this.step=this.angle=0
    this.message=''
    this.state='初始化'
  }

  lose() {
    const lost=this.state!=='初始化'
    if(lost && this.state!=='跟踪丢失') this.losses++
    this.reset()
    if(lost) this.state='跟踪丢失'
  }

  update(world,cells,findPlane) {
    if(!world || !world.elements.every(Number.isFinite) || Math.abs(world.determinant()-1)>.02)
      return this.lose()
    const eye=position(world)
    if(this.last) {
      this.step=eye.distanceTo(position(this.last))
      this.angle=rotation(world).angleTo(rotation(this.last))
      if(this.step>1 || this.angle>.35) return this.lose()
    }
    if(cells<4) return this.lose()
    this.cells=cells
    this.last=world.clone()
    this.streak++
    if(this.anchor) return
    if(!this.first && !this.forcePoint && this.streak%4===0) {
      const c=candidate(findPlane?.(),eye)
      const ref=this.reference
      if(!c || !ref || ref.plane.normal.dot(c.plane.normal)<.995 ||
        Math.abs(ref.plane.distanceToPoint(c.center))>.12 ||
        ref.center.distanceTo(c.center)>1) {
        this.reference=c
        this.samples=0
      }
      if(c) this.samples++
      this.surface=this.samples>=3 ? c : null
    }
    if(this.streak>=12) this.state='可放置'
  }

  place(ndc,camera) {
    if(this.state!=='可放置' || !ndc) return
    const eye=position(this.last)
    const ray=new Ray(eye,new V(ndc.x,ndc.y,.5).unproject(camera).sub(eye).normalize())
    let point, matrix=new Matrix4()
    if(this.surface) {
      const {plane,center}=this.surface
      const n=plane.normal
      point=ray.intersectPlane(plane,new V())
      if(!point || ray.direction.dot(n)>-.2 || point.distanceTo(center)>2 ||
        eye.distanceTo(point)>100 || eye.distanceTo(point)<.5) {
        this.message='交点超出候选区域，请靠近画面中心点选或改用双视角。'
        return
      }
      matrix.makeRotationFromQuaternion(new Quaternion().setFromUnitVectors(new V(0,1,0),n))
    } else {
      if(!this.first) {
        this.first=ray
        this.message=''
        return
      }
      point=triangulate(this.first,ray)
      if(!point) {
        this.message='视差不足或两次点选不匹配。继续横移，再点同一点。'
        return
      }
      matrix.makeRotationY(.45)
    }
    this.anchor=Object.freeze({
      id:'a'+(++serial),modelId:'orange-cube',placedAt:new Date().toISOString(),
      mode:this.surface?'地图候选面':'双视角世界点',
      world:Object.freeze(matrix.setPosition(point).toArray())
    })
    this.first=null
    this.message=''
    this.state='已锚定'
    return this.anchor
  }
}
