import {observeVideo} from './frames.mjs'
import * as T from 'three'
import {cameraWorld, calibrate} from './pose.mjs'
import {AnchorManager, screenPoint, size, texture, boundary, limits, States} from './anchor.mjs'
import {VisualPlaneDetector} from './visual-plane.mjs'

const $ = selector => document.querySelector(selector)
const video = $('video'), start = $('#start'), stop = $('#stop'), stage = $('section')
const version='M06-S6'
$('#version').textContent=version+' · '+import.meta.url.split('/').pop()
const hints={
  [States.INITIALIZING]:'正在建立空间地图，请缓慢移动手机。',
  [States.SCANNING]:'请带入桌沿并缓慢左右移动。',
  [States.CANDIDATE]:'正在比对桌面，请缓慢移动手机。',
  [States.STABLE]:'已锁定，点击绿色区域放置。桌面移动后请重新扫描。',
  [States.DEGRADED]:'请看回原区域，或重新扫描。',
  [States.ANCHORED]:'展品已放置，可移动手机从不同角度观察。',
  [States.LOST]:'空间跟踪已中断，请重新扫描。'
}
let active,stats
$('#copy').onclick=async()=>{
  if(!stats)return
  const media=stats.media
  const data=JSON.stringify({...stats,rates:{
    visible:media?.checks?media.visible/media.checks:null,
    moving:media?.checks?media.moving/media.checks:null,
    continuous:stats.frames?(stats.continuous??0)/stats.frames:null,
    placed:stats.baseline?null:Number(!!stats.click?.counts['通过'])
  }})
  try {
    await navigator.clipboard.writeText(data)
    $('#copy').textContent='已复制'
  }catch{window.prompt('请复制匿名统计',data)}
}
function record(stage,reason,details){
  const group=stats[stage]??={counts:{},examples:{}}
  group.counts[reason]=(group.counts[reason]??0)+1
  group.examples[reason]??={frame:stats.frames,...details}
}
function status(state, hint) {
  $('#state').textContent = state
  $('#hint').textContent = hint
}

function release(alva) {
  if (!alva) return
  alva.system.delete()
  // 此版本未导出 _free。每次 Initialize 独占 WASM 堆，释放实例引用后由浏览器回收。
}

function end(message = '摄像头已停止。再次启动将建立新坐标系。') {
  const s = active
  active = null
  if (s) {
    s.monitor?.stop()
    s.motion?.abort()
    s.finish?.()
    if(stats)stats.exit=message
    clearTimeout(s.timeout)
    s.stream?.getTracks().forEach(t => { t.onended = null; t.stop() })
    video.onresize=null
    video.pause()
    video.srcObject = null
    s.cube?.geometry.dispose()
    s.cube?.material.dispose()
    if (s.renderer) {
      s.renderer.domElement.remove()
      s.renderer.dispose()
      s.renderer.forceContextLoss()
    }
    s.resize?.disconnect()
    s.ctx?.canvas.remove()
    release(s.alva)
    s.alva = null
  }
  start.textContent = '启动后置摄像头'
  stop.disabled = true
  $('#info').textContent = version
  $('#reset').disabled = true
  $('#debug').textContent = ''
  stage.onpointerdown = stage.onpointerup = stage.onpointercancel = stage.onclick = $('#reset').onclick = null
  status('未启动', message)
}

function fail(s, error) {
  if (active !== s) return
  const reason = {
    NotAllowedError:'请在 Safari 网站设置中允许摄像头，并检查自动播放权限。',
    NotFoundError:'未检测到摄像头。',
    OverconstrainedError:'未找到可用的后置摄像头。',
    NotReadableError:'摄像头可能被占用，请关闭其他相机应用。'
  }[error.name]
  end(reason || s.phase + '失败，请重试。' + error.message)
}

async function begin() {
  end()
  if (!isSecureContext) return end('请通过受信任的 HTTPS 地址访问。')
  if (!navigator.mediaDevices?.getUserMedia) return end('此浏览器无法访问摄像头，请使用 Safari。')
  const s = active = {phase:'摄像头启动'}
  const query=new URLSearchParams(location.search)
  const mode=['alva','visual','hybrid'].includes(query.get('detector'))?query.get('detector'):'visual'
  stats={version:$('#version').textContent,frames:0,skipped:0,duplicates:0,limits,
    baseline:query.has('baseline'),detector:mode,highlights:[],detectorCalls:{visual:0,alva:0}}
  $('#copy').textContent='复制统计'
  start.textContent = '重启跟踪'
  stop.disabled = false
  status('初始化','请允许访问后置摄像头。')
  try {
    let motion
    if(!stats.baseline){
      s.motion=new AbortController()
      const permission=window.DeviceMotionEvent?.requestPermission?.()
      permission?.then(value=>{if(active===s)stats.motionPermission=value})
        .catch(()=>{if(active===s)stats.motionPermission='error'})
      window.addEventListener('devicemotion',event=>{
        const a=event.accelerationIncludingGravity,b=event.acceleration
        if(!a||![a.x,a.y,a.z].every(Number.isFinite))return
        const axis=new T.Vector3(a.x,a.y,a.z)
        if(b&&[b.x,b.y,b.z].every(Number.isFinite))axis.sub(new T.Vector3(b.x,b.y,b.z))
        if(axis.length()<7||axis.length()>12)return
        const angle=(screen.orientation?.angle??window.orientation??0)*Math.PI/180
        axis.applyAxisAngle(new T.Vector3(0,0,1),angle)
        motion={axis,time:performance.now()}
      },{signal:s.motion.signal})
    }
    const stream = await navigator.mediaDevices.getUserMedia({
      video:{facingMode:{exact:'environment'},width:{ideal:1280},height:{ideal:720}}, audio:false
    })
    if (active !== s) return stream.getTracks().forEach(t=>t.stop())
    s.stream = stream
    const track=stream.getVideoTracks()[0]
    s.monitor=observeVideo(video,track,stats,reason=>{
      if(active!==s)return
      if(track.readyState==='ended')return end('视频流已结束，请重新启动。')
      if(s.interrupt)s.interrupt(reason)
      else if(reason)status('媒体异常',reason)
      else if(stats.baseline)status('视频基线','仅预览后摄，请移动手机检查画面。')
      else status('初始化',s.phase)
    },limits.timeoutMs)
    track.onended = () => {if(active === s) end('视频流已结束，请重新启动。')}
    s.timeout = setTimeout(()=>{if(active===s) end(s.phase+'超时，请检查网络并重试。')},30000)
    video.srcObject = stream
    video.muted = true
    await video.play()
    if (active !== s) return
    s.vw = video.videoWidth
    s.vh = video.videoHeight
    if (!s.vw || !s.vh) throw Error('没有视频尺寸')
    clearTimeout(s.timeout)
    stats.input=[s.vw,s.vh]
    video.onresize=()=>{
      if(active!==s)return
      if(track.readyState==='ended')return end('视频流已结束，请重新启动。')
      if(video.videoWidth!==s.vw||video.videoHeight!==s.vh)rotated()
    }
    if(stats.baseline)return status('视频基线','仅预览后摄，请移动手机检查画面。')
    const scale = Math.min(1,640/Math.max(s.vw,s.vh))
    const w = Math.round(s.vw*scale), h = Math.round(s.vh*scale)
    stats.sample=[w,h]
    s.phase = 'AlvaAR / WASM 加载'
    status('初始化','正在加载视觉跟踪模块…')
    const url = new URL('vendor/alva_ar.js', document.baseURI).href
    const {AlvaAR} = await import(/* @vite-ignore */ url)
    if (active !== s) return
    const alva = await AlvaAR.Initialize(w,h,45)
    if (active !== s) return release(alva)
    s.alva = alva
    s.phase = 'WebGL 初始化'
    const canvas = Object.assign(document.createElement('canvas'),{width:w,height:h})
    const sampler=canvas.cloneNode().getContext('2d',{willReadFrequently:true})
    s.ctx = canvas.getContext('2d',{willReadFrequently:true})
    const renderer = s.renderer = new T.WebGLRenderer({alpha:true,antialias:true})
    renderer.setSize(w,h,false)
    stage.append(canvas, renderer.domElement)
    // 以原生视频的实际内容框为准，消除采样分辨率取整带来的偏差。
    function fit(){
      const rect=video.getBoundingClientRect()
      const scale=Math.min(rect.width/s.vw,rect.height/s.vh)
      for(const layer of [canvas,renderer.domElement]){
        Object.assign(layer.style,{width:s.vw*scale+'px',height:s.vh*scale+'px',margin:'auto',objectFit:'fill'})
      }
    }
    fit()
    s.resize=new ResizeObserver(fit)
    s.resize.observe(video)
    const camera = new T.PerspectiveCamera()
    calibrate(camera, alva.intrinsics)
    const scene = new T.Scene()
    const geometry = new T.BoxGeometry(size,size,size).translate(0,size/2,0)
    const cube = s.cube = new T.Mesh(geometry,new T.MeshStandardMaterial({color:0xff903d}))
    cube.matrixAutoUpdate = cube.visible = false
    const light = new T.DirectionalLight(0xfff3d6,1.3)
    light.position.set(3,5,2)
    scene.add(cube, light, new T.HemisphereLight(0xffffff,0x835130,.75))
    s.phase = '跟踪'
    s.phase='跟踪采样'
    status(stats.media.problem?'媒体异常':'初始化',stats.media.problem||'请缓慢移动手机，继续扫描桌面')
    const manager = new AnchorManager({sampleMs:66})
    const detector = new VisualPlaneDetector(alva.intrinsics)
    let scanningSince
    let down,up,epoch=0
    function viewport(){
      const rect=video.getBoundingClientRect()
      const scale=Math.min(rect.width/s.vw,rect.height/s.vh)
      return {rect,width:s.vw*scale,height:s.vh*scale}
    }
    const debug = $('#debug')
    let lastFrame = performance.now()
    let since = performance.now(), frames = 0
    const world = new T.Matrix4()
    let interval, interruption
    function finishHighlight(time,reason) {
      if(!interval)return
      interval.durationMs=time-interval.time
      interval.end=reason
      stats.visibleMs=(stats.visibleMs??0)+interval.durationMs
      stats.longestMs=Math.max(stats.longestMs??0,interval.durationMs)
      interruption={id:interval.id,time}
      interval=null
    }
    s.finish=()=>finishHighlight(performance.now(),stats.exit)
    function draw() {
      const {state,anchor,preview,streak,cells,quality:q,angle,step,message} = manager
      const clock=performance.now()
      if(preview?.ready&&!interval){
        const id=manager.surface.id
        interval={id,time:clock,source:manager.surface.source??'alva'}
        if(interruption)Object.assign(interval,{recoveryMs:clock-interruption.time,samePlane:id===interruption.id})
        if(stats.highlights.length<200)stats.highlights.push(interval)
      }
      else if(!preview?.ready)finishHighlight(clock,anchor?'已放置':manager.reason)
      cube.visible = state===States.ANCHORED
      renderer.render(scene,camera)
      const ctx=s.ctx
      ctx.clearRect(0,0,w,h)
      if(preview) {
        ctx.beginPath()
        for(const p of preview.outline) ctx.lineTo((1+p.x)*w/2,(1-p.y)*h/2)
        ctx.closePath()
        ctx.fillStyle=preview.ready?'rgba(36,255,160,.34)':state===States.DEGRADED?'rgba(245,193,112,.12)':'rgba(220,240,255,.15)'
        ctx.strokeStyle=preview.ready?'#adffdf':state===States.DEGRADED?'#f5c178':'#d4ebf4'
        ctx.lineWidth=2
        ctx.setLineDash(state===States.DEGRADED?[6,5]:[])
        ctx.fill()
        ctx.save()
        ctx.clip()
        ctx.stroke()
        ctx.restore()
      }
      $('#reset').textContent=anchor?'重置并重新放置':'重新扫描平面'
      const hint=message||(state===States.DEGRADED?manager.reason+'。'+hints[state]:
        !manager.surface&&stats.motionPermission==='denied'?'请允许 Safari 访问动作与方向，以区分桌面和墙面。':hints[state])
      status(state,hint+(preview||cube.visible?' 候选面，水平未确认。显示范围为估计值。':''))
      if(stats.media.fallback)$('#hint').textContent+=' · '+stats.media.fallback+'，已回退采样'
      if(stats.media.problem)status('媒体异常',stats.media.problem+'，已暂停放置')
      if(!debug.hidden) {
        const fmt = values => values.map(x=>x.toFixed(3)).join(' ')
        const main=Object.entries(stats.window?.counts??{}).filter(([key])=>key!=='通过').sort((a,b)=>b[1]-a[1])[0]
        debug.textContent = s.vw+'×'+s.vh+' '+stats.media.mode+' 呈现 '+(stats.media.presentedFrames??'-')+' 计数 '+(stats.media.count??'-')+'\n帧 '+stats.frames+' · 主要拒绝 '+(main?.join(' × ')??'无')+'\n连续 '+streak+' 帧 · 纹理 '+cells+'/12 · '+manager.reason+
          '\n平面 '+(manager.surface?'#'+manager.surface.id+' 已锁定 '+Math.round(manager.lastTime-manager.surface.lockedAt)+' ms':'扫描中')+
          ' 角度 '+(q.angle?.toFixed(2)??'-')+'° 偏移 '+(q.offset?.toFixed(3)??'-')+
          '\n帧间位移 '+step.toFixed(3)+' · 转角 '+(angle*180/Math.PI).toFixed(1)+'°'+
          (manager.last?'\n相机中心 '+fmt(manager.last.elements.slice(12,15)):'')+
          (anchor?'\n'+anchor.id+' '+anchor.modelId+' '+anchor.mode+' '+anchor.placedAt+'\nT_wa 列主序 '+fmt(anchor.world):'')
      }
    }
    $('#reset').disabled = false
    $('#reset').onclick = () => {
      epoch++
      down=up=null
      manager.reset()
      manager.reason='手动重新扫描'
      detector.reset()
      scanningSince=undefined
      draw()
    }
    stage.onpointerdown=e=>{
      up=null
      down=e.isPrimary&&e.button===0?{epoch,frame:stats.frames,plane:manager.surface?.id,
        ready:!!manager.preview?.ready,id:e.pointerId,x:e.clientX,y:e.clientY}:null
    }
    stage.onpointerup=e=>{
      if(down?.id===e.pointerId&&Math.hypot(e.clientX-down.x,e.clientY-down.y)<=24)
        up={x:e.clientX,y:e.clientY}
    }
    stage.onpointercancel=()=>{down=up=null}
    stage.onclick = e => {
      const {rect,width,height}=viewport()
      const {x,y}=up??{x:e.clientX,y:e.clientY}
      const ndc=screenPoint(x,y,rect,s.vw,s.vh)
      const d=boundary(ndc,manager.preview?.outline,width,height)
      const detail={down:down?.frame,frame:stats.frames,x,y,click:[e.clientX,e.clientY],pad:[(rect.width-width)/2,(rect.height-height)/2],boundary:d}
      const expired=!up||!down?.ready||down.epoch!==epoch||down.plane!==manager.surface?.id||
        manager.preview?.width!==width||manager.preview?.height!==height
      down=up=null
      const reason=s.monitor.unavailable()||stats.media.problem
      if(reason||performance.now()-lastFrame>limits.timeoutMs)return s.interrupt(reason||'采样超时')
      if(manager.anchor)return
      if(expired){
        record('click',manager.preview?.ready?'触点或预览已失效':'无有效预览',detail)
        manager.message=manager.preview?.ready?'请重新点击高亮区域':''
        return draw()
      }
      const anchor = manager.place(ndc,camera,performance.now())
      stats.lastClick=detail
      record('click',anchor?'通过':manager.preview?manager.reason:'无有效预览',detail)
      if(anchor) {
        cube.matrix.fromArray(anchor.world)
        cube.matrixWorldNeedsUpdate = true
      }
      draw()
    }
    s.interrupt=reason=>{
      epoch++
      down=up=null
      manager.lose(reason)
      detector.reset()
      scanningSince=undefined
      draw()
    }
    lastFrame=performance.now()
    s.monitor.start(now=>{
      try {
        if(video.videoWidth!==s.vw||video.videoHeight!==s.vh)return rotated()
        const started=lastFrame=now
        stats.first??=now
        sampler.drawImage(video,0,0,w,h)
        const frame=sampler.getImageData(0,0,w,h)
        const pose = alva.findCameraPose(frame)
        const cells=texture(frame)
        const wasReady=!!manager.preview?.ready
        const validShape=pose?.length===16&&pose.every(Number.isFinite)
        if(validShape)cameraWorld(pose,world)
        const up=validShape&&motion&&Math.abs(started-motion.time)<200?
          motion.axis.clone().transformDirection(world):null
        scanningSince??=started
        const allowAlva=mode==='alva'||mode==='hybrid'&&started-scanningSince>=5000
        manager.update(validShape?world:null,cells,allowAlva&&up?()=>{
          stats.detectorCalls.alva++
          return alva.findPlane(80)
        }:null,!!pose&&!validShape,started,mode!=='alva'?()=>{
          stats.detectorCalls.visual++
          const at=performance.now()
          const result=detector.sample(frame,world,started,up)
          record('visual',detector.reason,{...detector.counts,ms:performance.now()-at})
          return result
        }:null,up)
        if(!manager.last||manager.streak===1){
          detector.reset()
          scanningSince=undefined
        }
        record('tracking',!pose?'上游空位姿':!manager.last?manager.reason:cells<4?'弱纹理':'通过',{cells,step:manager.step,angle:manager.angle,...manager.jump})
        if(manager.last){
          stats.valid=(stats.valid??0)+1
          stats.longestStreak=Math.max(stats.longestStreak??0,manager.streak)
          if(manager.streak>1)stats.continuous=(stats.continuous??0)+1
        }
        if(manager.sampled)record('window',manager.sampleReason,manager.quality)
        if(manager.last) {
          world.decompose(camera.position,camera.quaternion,camera.scale)
          camera.updateMatrixWorld()
          const {width,height}=viewport()
          manager.prepare(camera,width,height)
          if(manager.surface&&!manager.anchor)record('preview',manager.reason,manager.quality)
        }
        if(wasReady&&!manager.preview?.ready)epoch++
        if(manager.surface&&detector.reference)detector.reset()
        if(manager.preview)stats.firstCandidateMs??=now-stats.first
        if(manager.preview?.ready)stats.firstHighlightMs??=now-stats.first
        stats.losses=manager.losses
        draw()
        stats.lastProcessingMs=performance.now()-started
        stats.processingMs=(stats.processingMs??0)+stats.lastProcessingMs
        frames++
        if (now-since >= 1000) {
          $('#info').textContent = Math.round(frames*1000/(now-since))+' FPS · 丢失 '+manager.losses
          since = now
          frames = 0
        }
      } catch(e){fail(s,e)}
    })
  } catch (e) {fail(s,e)}
}

function rotated() {
  if (active) end('方向或视频尺寸已改变，请保持新方向并重新启动。')
}
start.onclick = begin
$('#toggle').onchange = e => {
  $('#debug').hidden = !e.target.checked
  $('#debug').textContent = ''
}
stop.onclick = () => end()
window.addEventListener('orientationchange',rotated)
screen.orientation?.addEventListener('change',rotated)
window.addEventListener('pagehide',()=>end())
document.addEventListener('visibilitychange',()=>{if(document.hidden) end()})
