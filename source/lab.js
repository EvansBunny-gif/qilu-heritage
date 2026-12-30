import * as T from 'three'
import {cameraWorld, calibrate} from './pose.mjs'
import {AnchorManager, screenPoint, size, texture, boundary, limits, newFrame} from './anchor.mjs'

const $ = selector => document.querySelector(selector)
const video = $('video'), start = $('#start'), stop = $('#stop'), stage = $('section')
$('#version').textContent='M06-S2 · '+import.meta.url.split('/').pop()
let active,stats
$('#copy').onclick=async()=>{
  if(!stats)return
  const data=JSON.stringify(stats)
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
function advice(reason){
  if(/上游|纹理|矩阵|位姿中断/.test(reason))return '对准有纹理的静止桌面，补光并缓慢横移'
  if(/掠射|反向|过近|距离|面距/.test(reason))return '提高机位，向下拍摄桌面'
  if(/不可见|面积|范围/.test(reason))return '让目标靠近画面中心'
  return '请缓慢移动手机，继续扫描桌面'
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
    if(s.videoFrames) video.cancelVideoFrameCallback(s.id)
    else cancelAnimationFrame(s.id)
    clearInterval(s.watch)
    clearTimeout(s.timeout)
    s.stream?.getTracks().forEach(t => { t.onended = null; t.stop() })
    video.pause()
    video.srcObject = null
    s.cube?.geometry.dispose()
    s.cube?.material.dispose()
    if (s.renderer) {
      s.renderer.domElement.remove()
      s.renderer.dispose()
      s.renderer.forceContextLoss()
    }
    s.ctx?.canvas.remove()
    release(s.alva)
    s.alva = null
  }
  start.textContent = '启动后置摄像头'
  stop.disabled = true
  $('#info').textContent = 'M06-S2'
  $('#reset').disabled = true
  $('#debug').textContent = ''
  stage.onpointerdown = stage.onpointerup = stage.onclick = $('#reset').onclick = null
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
  start.textContent = '重启跟踪'
  stop.disabled = false
  status('初始化','请允许访问后置摄像头。')
  try {
    const stream = await navigator.mediaDevices.getUserMedia({
      video:{facingMode:{exact:'environment'},width:{ideal:1280},height:{ideal:720}}, audio:false
    })
    if (active !== s) return stream.getTracks().forEach(t=>t.stop())
    s.stream = stream
    stream.getVideoTracks()[0].onended = () => {if(active === s) end('摄像头已中断，请重新启动。')}
    s.timeout = setTimeout(()=>{if(active===s) end(s.phase+'超时，请检查网络并重试。')},30000)
    video.srcObject = stream
    video.muted = true
    await video.play()
    if (active !== s) return
    s.vw = video.videoWidth
    s.vh = video.videoHeight
    if (!s.vw || !s.vh) throw Error('没有视频尺寸')
    const scale = Math.min(1,640/Math.max(s.vw,s.vh))
    const w = Math.round(s.vw*scale), h = Math.round(s.vh*scale)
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
    s.ctx = canvas.getContext('2d',{willReadFrequently:true})
    const renderer = s.renderer = new T.WebGLRenderer({alpha:true,antialias:true})
    renderer.setSize(w,h,false)
    stage.append(canvas, renderer.domElement)
    const camera = new T.PerspectiveCamera()
    calibrate(camera, alva.intrinsics)
    const scene = new T.Scene()
    const geometry = new T.BoxGeometry(size,size,size).translate(0,size/2,0)
    const cube = s.cube = new T.Mesh(geometry,new T.MeshStandardMaterial({color:0xff903d}))
    cube.matrixAutoUpdate = cube.visible = false
    const light = new T.DirectionalLight(0xfff3d6,1.3)
    light.position.set(3,5,2)
    scene.add(cube, light, new T.HemisphereLight(0xffffff,0x835130,.75))
    clearTimeout(s.timeout)
    s.phase = '跟踪'
    status('初始化','请缓慢移动手机，继续扫描桌面')
    const manager = new AnchorManager(true)
    stats={version:$('#version').textContent,frames:0,skipped:0,duplicates:0,limits}
    $('#copy').textContent='复制统计'
    let down,up,epoch=0
    function viewport(){
      const rect=canvas.getBoundingClientRect()
      const scale=Math.min(rect.width/w,rect.height/h)
      return {rect,width:w*scale,height:h*scale}
    }
    const debug = $('#debug')
    let previous = {}, lastFrame = performance.now()
    let since = performance.now(), frames = 0
    const world = new T.Matrix4()
    function draw() {
      const {state,anchor,preview,streak,cells,quality:q,angle,step,message} = manager
      const clock=performance.now()
      if(preview)stats.since??=clock
      else if(stats.since!=null){
        const ms=clock-stats.since
        stats.visibleMs=(stats.visibleMs??0)+ms
        stats.longestMs=Math.max(stats.longestMs??0,ms)
        delete stats.since
      }
      cube.visible = state==='已锚定'
      renderer.render(scene,camera)
      const ctx=s.ctx
      if(s.painted) ctx.putImageData(s.frame,0,0)
      s.painted=!!preview
      if(preview) {
        ctx.beginPath()
        for(const p of preview.outline) ctx.lineTo((1+p.x)*w/2,(1-p.y)*h/2)
        ctx.closePath()
        ctx.fillStyle='rgba(36,255,195,.32)'
        ctx.strokeStyle='#adffdf'
        ctx.lineWidth=2
        ctx.fill()
        ctx.save()
        ctx.clip()
        ctx.stroke()
        ctx.restore()
      }
      const hint=preview ? '候选面，水平未确认 · 轻点绿色填充区一次。估计范围，非桌面边界。' :
        cube.visible ? '候选面，水平未确认 · 移动手机观察。再次放置请先重置。' :
        manager.reason+' · '+advice(manager.reason)
      status(state,message ? message+(preview?' · 候选面，水平未确认。高亮范围为估计值，不代表桌面边界。':'') : hint)
      if(!debug.hidden) {
        const fmt = values => values.map(x=>x.toFixed(3)).join(' ')
        const main=Object.entries(stats.window?.counts??{}).filter(([key])=>key!=='通过').sort((a,b)=>b[1]-a[1])[0]
        debug.textContent = '帧 '+stats.frames+' · 主要拒绝 '+(main?.join(' × ')??'无')+'\n连续 '+streak+' 帧 · 纹理 '+cells+'/12 · '+manager.reason+
          '\n有效 '+(q.valid??0)+'/'+(q.total??0)+' · 一致样本 '+(q.count??0)+'/'+(q.total??0)+' ('+Math.round(100*(q.ratio??0))+'%)'+
          ' 角度 '+(q.angle?.toFixed(2)??'-')+'° 偏移 '+(q.offset?.toFixed(3)??'-')+
          '\n交点波动 '+(q.jitter?.toFixed(3)??'-')+
          '\n帧间位移 '+step.toFixed(3)+' · 转角 '+(angle*180/Math.PI).toFixed(1)+'°'+
          (manager.last?'\n相机中心 '+fmt(manager.last.elements.slice(12,15)):'')+
          (anchor?'\n'+anchor.id+' '+anchor.modelId+' '+anchor.mode+' '+anchor.placedAt+'\nT_wa 列主序 '+fmt(anchor.world):'')
      }
    }
    $('#reset').disabled = false
    $('#reset').onclick = () => {
      epoch++
      manager.reset()
      draw()
    }
    stage.onpointerdown=e=>{
      up=null
      down={epoch,frame:stats.frames,ready:!!manager.preview,id:e.pointerId}
    }
    stage.onpointerup=e=>{
      if(down?.id===e.pointerId)up={x:e.clientX,y:e.clientY}
    }
    stage.onclick = e => {
      const {rect,width,height}=viewport()
      const {x,y}=up??{x:e.clientX,y:e.clientY}
      const ndc=screenPoint(x,y,rect,w,h)
      const d=boundary(ndc,manager.preview?.outline,width,height)
      const detail={down:down?.frame,frame:stats.frames,x,y,click:[e.clientX,e.clientY],pad:[(rect.width-width)/2,(rect.height-height)/2],boundary:d}
      const expired=down&&(!down.ready||down.epoch!==epoch)
      down=up=null
      if(performance.now()-lastFrame>750)manager.lose('视频超时')
      if(manager.anchor)return
      if(manager.preview&&performance.now()-s.sampleTime>250){manager.clearSurface();manager.state='扫描中';manager.reason='候选已过期'}
      if(expired&&manager.preview){
        record('click','预览已变化',detail)
        manager.message='预览已变化，请点击高亮区域'
        return draw()
      }
      const anchor = manager.place(ndc,camera)
      stats.lastClick=detail
      record('click',anchor?'通过':manager.preview?manager.reason:'无有效预览',detail)
      if(anchor) {
        cube.matrix.fromArray(anchor.world)
        cube.matrixWorldNeedsUpdate = true
      }
      draw()
    }
    s.videoFrames=typeof video.requestVideoFrameCallback==='function'
    function schedule(){
      s.id=s.videoFrames?video.requestVideoFrameCallback(tick):requestAnimationFrame(tick)
    }
    s.watch=setInterval(()=>{
      if(active===s && performance.now()-lastFrame>750 && manager.last){
        epoch++
        manager.lose('视频超时')
        draw()
      }
    },150)
    function tick(now,meta) {
      if (active !== s) return
      try {
        if(now-lastFrame>750 && manager.last) {
          epoch++
          manager.lose('视频超时')
          draw()
        }
        if (video.readyState >= 2 && newFrame(previous,meta,video.currentTime)) {
          if (video.videoWidth !== s.vw || video.videoHeight !== s.vh) return rotated()
          const started=performance.now()
          if(meta&&previous.presentedFrames)stats.skipped+=Math.max(0,meta.presentedFrames-previous.presentedFrames-1)
          previous=meta??{time:video.currentTime}
          stats.frames++
          stats.mediaTime=meta?.mediaTime??video.currentTime
          stats.presented=meta?.presentedFrames
          stats.first??=now
          s.ctx.drawImage(video,0,0,w,h)
          lastFrame = now
          s.painted=false
          const frame = s.frame = s.ctx.getImageData(0,0,w,h)
          const pose = alva.findCameraPose(frame)
          const cells=texture(frame)
          if(manager.surface&&started-s.sampleTime>250)manager.clearSurface()
          const wasReady=!!manager.preview
          manager.update(pose && cameraWorld(pose,world),cells,()=>alva.findPlane(80))
          record('tracking',!pose?'无位姿':!manager.last?manager.reason:cells<4?'弱纹理':'通过',{cells,step:manager.step,angle:manager.angle,...manager.jump})
          if(manager.sampled)s.sampleTime=started
          if(manager.sampled)record('window',manager.sampleReason,manager.quality)
          if(manager.last) {
            world.decompose(camera.position,camera.quaternion,camera.scale)
            camera.updateMatrixWorld()
            const {width,height}=viewport()
            manager.prepare(camera,width,height)
            if(manager.surface&&manager.streak>=12)record('preview',manager.reason,manager.quality)
          }
          if(wasReady&&!manager.preview)epoch++
          if(manager.preview)stats.firstHighlightMs??=now-stats.first
          stats.losses=manager.losses
          draw()
          stats.processingMs=(stats.processingMs??0)+performance.now()-started
          frames++
          if (now-since >= 1000) {
            $('#info').textContent = Math.round(frames*1000/(now-since))+' FPS · 丢失 '+manager.losses
            since = now
            frames = 0
          }
        }else stats.duplicates++
        schedule()
      } catch (e) {fail(s,e)}
    }
    schedule()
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
