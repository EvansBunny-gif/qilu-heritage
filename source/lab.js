import * as T from 'three'
import {cameraWorld, calibrate} from './pose.mjs'
import {AnchorManager, screenPoint, size, texture} from './anchor.mjs'

const $ = selector => document.querySelector(selector)
const video = $('video'), start = $('#start'), stop = $('#stop'), stage = $('section')
$('#version').textContent='M06-S1 · '+import.meta.url.split('/').pop()
let active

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
    cancelAnimationFrame(s.id)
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
  $('#info').textContent = 'M06-S1'
  $('#reset').disabled = true
  $('#debug').textContent = ''
  stage.onclick = $('#reset').onclick = null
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
    const manager = new AnchorManager()
    const debug = $('#debug')
    let previous = -1, lastFrame = performance.now()
    let since = performance.now(), frames = 0
    const world = new T.Matrix4()
    function draw() {
      const {state,anchor,preview,streak,cells,quality:q,angle,step,message} = manager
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
        ctx.stroke()
      }
      const hint=preview ? '候选面，水平未确认 · 轻点高亮区一次。范围为估计值，不代表桌面边界。' :
        cube.visible ? '候选面，水平未确认 · 移动手机观察。再次放置请先重置。' :
        '请缓慢移动手机，继续扫描桌面'
      status(state,message ? message+(preview?' · 候选面，水平未确认。高亮范围为估计值，不代表桌面边界。':'') : hint)
      if(!debug.hidden) {
        const fmt = values => values.map(x=>x.toFixed(3)).join(' ')
        debug.textContent = '连续 '+streak+' 帧 · 纹理 '+cells+'/12 · '+manager.reason+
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
      manager.reset()
      draw()
    }
    stage.onclick = e => {
      if(performance.now()-lastFrame>750) {
        manager.lose('视频超时')
        return draw()
      }
      const ndc = screenPoint(e.clientX,e.clientY,canvas.getBoundingClientRect(),w,h)
      const anchor = manager.place(ndc,camera)
      if(anchor) {
        cube.matrix.fromArray(anchor.world)
        cube.matrixWorldNeedsUpdate = true
      }
      draw()
    }
    function tick(now) {
      if (active !== s) return
      try {
        if(now-lastFrame>750 && manager.last) {
          manager.lose()
          draw()
        }
        if (video.readyState >= 2 && previous !== video.currentTime) {
          if (video.videoWidth !== s.vw || video.videoHeight !== s.vh) return rotated()
          previous = video.currentTime
          s.ctx.drawImage(video,0,0,w,h)
          lastFrame = now
          s.painted=false
          const frame = s.frame = s.ctx.getImageData(0,0,w,h)
          const pose = alva.findCameraPose(frame)
          manager.update(pose && cameraWorld(pose,world),texture(frame),()=>alva.findPlane(80))
          if(manager.last) {
            world.decompose(camera.position,camera.quaternion,camera.scale)
            camera.updateMatrixWorld()
            manager.prepare(camera)
          }
          draw()
          frames++
          if (now-since >= 1000) {
            $('#info').textContent = Math.round(frames*1000/(now-since))+' FPS · 丢失 '+manager.losses
            since = now
            frames = 0
          }
        }
        s.id = requestAnimationFrame(tick)
      } catch (e) {fail(s,e)}
    }
    s.id = requestAnimationFrame(tick)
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

