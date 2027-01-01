import { Vector3 } from 'three'
import { openCamera, cameraError, gravity, videoFrames } from './ar/camera.mjs'
import { alvaEngine } from './ar/engine.mjs'
import { eye, groundHit, observation, pixels, virtualGround } from './ar/geometry.mjs'
import { grayscale, LandmarkMap } from './ar/landmarks.mjs'
import { disposeModel, loadExhibit, overlay } from './ar/render.mjs'
import { PlacementSession } from './ar/session.mjs'

const $ = selector => document.querySelector(selector)
const video = $('video'), stage = $('section')
const start = $('#start'), stop = $('#stop'), reset = $('#reset')
const query = new URLSearchParams(location.search)
const version = 'M06-S8 · ' + new URL(import.meta.url).pathname.split('/').pop()
$('#version').textContent = version
let active, latest, serial = 0

function status(state, hint) {
  if ($('#state').textContent !== state) $('#state').textContent = state
  if ($('#hint').textContent !== hint) $('#hint').textContent = hint
}

function record(s, event, details = {}, time = performance.now()) {
  const stats = s.stats
  stats.counts[event] = (stats.counts[event] ?? 0) + 1
  if (event === '隐藏') stats.firstLoss ??= { time: time - s.started, reason: details.reason }
  if (event === '恢复' || event === '失效') stats.longestHiddenMs = Math.max(stats.longestHiddenMs, details.hiddenMs ?? 0)
  stats.events.push({ ...details, event, time: Math.round(time - s.started), session: s.id })
  if (stats.events.length > 160) stats.events.shift()
}

function visibility(s, visible, time) {
  const anchor = s.state.anchor?.id
  if (s.modelAnchor !== anchor || s.visible !== visible) {
    if (s.modelHiddenSince != null) {
      s.stats.longestModelHiddenMs = Math.max(s.stats.longestModelHiddenMs, time - s.modelHiddenSince)
    }
    s.modelHiddenSince = anchor && !visible ? time : null
    s.modelAnchor = anchor
  }
  if (s.visible === visible) return
  if (s.visible) s.stats.visibleMs += time - s.visibleSince
  if (visible) s.visibleSince = time
  s.visible = visible
  record(s, visible ? '展品可见' : '展品隐藏', {
    anchor: s.state.anchor?.id, reason: s.state.gap?.reason || (s.state.trusted ? '出画或移除' : '跟踪不可用'),
  }, time)
}

function snapshot(s) {
  const state = s.state
  return {
    ...s.stats, session: s.id, map: state.map, trusted: state.trusted,
    plane: state.surface?.id ?? null, anchor: state.anchor?.id ?? null,
    matrix: state.anchor?.matrix.toArray() ?? null, destruction: state.destruction,
    modelVisible: Boolean(s.visible),
    visibleMs: s.stats.visibleMs + (s.visible ? performance.now() - s.visibleSince : 0),
    longestModelHiddenMs: Math.max(s.stats.longestModelHiddenMs,
      s.modelHiddenSince == null ? 0 : performance.now() - s.modelHiddenSince),
    hiddenMs: state.gap ? performance.now() - state.gap.since : 0,
  }
}

function end(message = '摄像头已停止。', source = '手动') {
  const s = active
  active = null
  if (s) {
    const time = performance.now()
    s.state.invalidate(message, time, false, source)
    visibility(s, false, time)
    s.controller.abort()
    clearTimeout(s.startup)
    clearInterval(s.watchdog)
    for (const release of [() => s.engine?.close(), () => s.overlay?.close(), () => disposeModel(s.object)]) {
      try { release() } catch (error) { record(s, '资源释放异常', { reason: error.message }) }
    }
    s.stats.exit = message
  }
  start.disabled = false
  stop.disabled = reset.disabled = true
  status('未启动', message)
  debug()
}

function debug() {
  if (!latest || $('#debug').hidden) return
  const { frames, poses, session, plane, anchor, destruction, landmarks, firstLoss, longestHiddenMs } = snapshot(latest)
  $('#debug').textContent = [
    `会话 ${session} · 帧 ${frames} · 位姿 ${poses}`,
    `平面 ${plane ?? '—'} · 锚点 ${anchor ?? '—'} · 销毁 ${destruction}`,
    `几何参考 ${landmarks?.witnessViews ?? 0} · 最长跟踪隐藏 ${Math.round(longestHiddenMs)} ms`,
    firstLoss ? '首次失效 ' + firstLoss.reason : '',
  ].filter(Boolean).join('\n')
}

function draw(s, time) {
  const state = s.state, mapLost = state.requiresRescan
  const world = state.trusted ? state.last.world : null
  const k = s.engine?.intrinsics
  s.view = world && k ? observation(world, k) : null
  visibility(s, Boolean(s.overlay?.draw(world, state.anchor)), time)
  reset.disabled = !mapLost && (!state.anchor || !state.trusted)
  if (mapLost) status('请重新放置', mapLost + '。请点击“重新放置”，建立新的虚拟地面。')
  else if (state.gap && state.surface) status('跟踪恢复中', '请慢慢看回原区域，正在核对原位置。')
  else if (state.anchor) {
    const note = s.modelError || (s.object ? '' : ' 正在加载展品模型。')
    status('已放置', '移动手机观察展品。' + note)
  } else if (state.surface && world) status('可放置', s.tapHint || '点击画面下方的虚拟地面放置展品。')
  else if (s.baseline) status('视频基线', '仅预览后置摄像头。')
  else if (s.loading) status('初始化', '正在初始化 AlvaAR 跟踪。')
  else if (s.stats.motionPermission === 'denied') status('等待运动权限', '请允许 Safari 使用动作与方向，再重新启动。')
  else status('正在定位', s.stats.firstPose == null ? '缓慢左右移动手机，帮助建立视觉地图。' :
    '缓慢移动手机，正在确认世界竖直方向。')
  debug()
}

async function configure(s, width, height) {
  if (s.loading) return
  s.loading = true
  if (s.engine) {
    s.state.invalidate('摄像头图像尺寸改变', performance.now(), Boolean(s.state.surface || s.state.anchor))
    s.engine.close()
    s.overlay.close()
    s.engine = s.overlay = s.view = null
    s.press = null
    s.up = []
  }
  s.input = [width, height]
  s.generation++
  const scale = Math.min(1, 640 / Math.max(width, height))
  const w = Math.round(width * scale), h = Math.round(height * scale)
  try {
    const engine = await alvaEngine(new URL('vendor/alva_ar.js', document.baseURI).href, w, h)
    if (active !== s) return engine.close()
    s.engine = engine
    s.overlay = overlay(stage, video, engine.intrinsics)
    s.ctx = Object.assign(document.createElement('canvas'), { width: w, height: h })
      .getContext('2d', { willReadFrequently: true })
    s.landmarks = new LandmarkMap(engine.intrinsics)
    s.stats.input = s.input
    s.stats.intrinsics = engine.intrinsics
    s.stats.engineMs ??= performance.now() - s.started
    s.loading = false
    draw(s, performance.now())
  } catch (error) {
    if (active === s) end(cameraError(error), '自动')
  }
}

function direction(s, world, time) {
  const raw = s.gravity(time)
  if (!raw || raw.time === s.gravityTime) return null
  s.gravityTime = raw.time
  const up = new Vector3(...raw.vector).transformDirection(world)
  s.stats.gravity++
  s.stats.firstGravity ??= time - s.started
  if (s.up.at(-1)?.dot(up) < .975) s.up = []
  s.up.push(up)
  if (s.up.length < 4) return null
  s.up.shift()
  return s.up.reduce((sum, point) => sum.add(point), new Vector3()).normalize()
}

function frame(s, time, mediaTime) {
  s.stats.frames++
  s.stats.mediaTime = mediaTime
  if (s.baseline) return status('视频基线', '仅预览后置摄像头。')
  if (s.loading) return
  if (!s.engine || video.videoWidth !== s.input[0] || video.videoHeight !== s.input[1]) {
    if (video.videoWidth && video.videoHeight) void configure(s, video.videoWidth, video.videoHeight)
    return
  }
  const { width, height } = s.ctx.canvas
  s.ctx.drawImage(video, 0, 0, width, height)
  const image = s.ctx.getImageData(0, 0, width, height)
  const result = s.engine.sample(image)
  result.map = s.generation + ':' + result.map
  if (result.world) {
    s.stats.poses++
    s.stats.firstPose ??= time - s.started
  }
  const lastMap = s.state.map
  const wasTrusted = s.state.trusted
  const trusted = s.state.update(result, time, (_, world) => s.landmarks.verify(grayscale(image), world))
  if (lastMap != null && lastMap !== result.map) {
    s.landmarks.reset()
    s.up = []
    s.press = null
  }
  if (trusted) {
    if (time - s.lastLandmark >= 65) {
      s.stats.landmarks = s.landmarks.update(grayscale(image), result.world, time)
      s.stats.maxLandmarkPoints = Math.max(s.stats.maxLandmarkPoints ?? 0, s.stats.landmarks.points)
      s.lastLandmark = time
    }
    if (!s.state.surface) {
      const up = direction(s, result.world, time)
      if (up && s.state.lock(virtualGround(eye(result.world), up), time)) {
        s.stats.firstReady ??= time - s.started
      }
    }
  } else {
    s.press = null
    if (wasTrusted) s.landmarks.breakTrack()
    if (!s.state.surface) s.up = []
  }
  draw(s, time)
}

async function begin() {
  if (active) return
  const s = active = latest = {
    id: 'S' + ++serial, started: performance.now(), controller: new AbortController(),
    generation: 0, up: [], lastLandmark: -Infinity, baseline: query.has('baseline'),
    stats: { version, frames: 0, poses: 0, gravity: 0, visibleMs: 0,
      longestHiddenMs: 0, longestModelHiddenMs: 0, counts: {}, events: [] },
  }
  const signal = s.controller.signal
  s.state = new PlacementSession(s.id, ({ event, time, ...details }) => record(s, event, details, time))
  start.disabled = true
  stop.disabled = false
  $('#copy').textContent = '复制统计'
  status('初始化', '请允许访问后置摄像头。')
  s.startup = setTimeout(() => { if (active === s) end('摄像头启动超时，请重试。', '自动') }, 30000)
  try {
    if (!s.baseline) {
      s.gravity = gravity(signal, permission => { s.stats.motionPermission = permission })
      s.asset = loadExhibit(query.get('exhibit'), document.documentElement.dataset.catalog, signal)
        .then(object => {
          if (active !== s) return disposeModel(object)
          s.object = object
          return object
        }).catch(error => { if (active === s) s.modelError = ' 模型加载失败。' + error.message })
    }
    const track = await openCamera(video, signal, () => end('摄像头视频流已结束，请重新启动。', '自动'))
    if (active !== s) return
    clearTimeout(s.startup)
    s.stats.cameraMs = performance.now() - s.started
    draw(s, performance.now())
    videoFrames(video, track, signal, (time, mediaTime) => {
      if (active !== s) return
      try { frame(s, time, mediaTime) } catch (error) { end(cameraError(error), '自动') }
    }, reason => {
      if (active !== s) return
      if (s.baseline) return status('媒体异常', reason)
      const now = performance.now()
      s.state.interrupt(reason, now)
      s.press = null
      draw(s, now)
    }, reason => record(s, '帧调度回退', { reason }))
    s.watchdog = setInterval(() => {
      const now = performance.now()
      if (s.state.gap) {
        s.state.tick(now)
        draw(s, now)
      }
    }, 160)
  } catch (error) {
    if (active === s) end(cameraError(error), '自动')
  }
}

function pointer(s, event, prefer = true) {
  if (!s?.view || !s.state.surface || s.state.anchor || !s.stats.input ||
      video.videoWidth !== s.input[0] || video.videoHeight !== s.input[1]) return null
  const rect = pixels(video), k = s.engine.intrinsics
  const x = (event.clientX - rect.x) / rect.width, y = (event.clientY - rect.y) / rect.height
  if (x < 0 || x >= 1 || y < 0 || y >= 1) return null
  const hit = groundHit(s.state.surface, s.view, { x: x * k.width, y: y * k.height })
  if (!hit && prefer) {
    s.tapHint = '请将手机稍微朝下，再点击画面下方。'
    draw(s, performance.now())
  }
  return hit
}

stage.onpointerdown = event => {
  const s = active
  if (!s || !event.isPrimary || event.button !== 0) return
  s.press = null
  if (!pointer(s, event)) return
  s.tapHint = ''
  s.press = { id: event.pointerId, surface: s.state.surface, x: event.clientX, y: event.clientY }
  stage.setPointerCapture(event.pointerId)
}
stage.onpointermove = event => {
  const press = active?.press
  if (press?.id === event.pointerId && Math.hypot(event.clientX - press.x, event.clientY - press.y) > 12) active.press = null
}
stage.onpointercancel = stage.onlostpointercapture = () => { if (active) active.press = null }
stage.onpointerup = event => {
  const s = active, press = s?.press
  if (!press || event.pointerId !== press.id) return
  s.press = null
  if (press.surface !== s.state.surface || Math.hypot(event.clientX - press.x, event.clientY - press.y) > 12) return
  const point = pointer(s, event)
  if (!point) return
  const now = performance.now(), anchor = s.state.place(press.surface, point, now)
  if (!anchor) return
  draw(s, now)
  s.asset.then(object => {
    if (active !== s || s.state.anchor !== anchor || !object) return
    try {
      s.overlay.model(anchor, object, press.surface.modelSize)
      record(s, '展品模型挂载', { anchor: anchor.id })
    } catch (error) {
      s.modelError = ' ' + error.message
    }
    draw(s, performance.now())
  })
}

reset.onclick = () => {
  const s = active
  if (!s) return
  s.press = null
  s.tapHint = ''
  const now = performance.now()
  if (s.state.requiresRescan) {
    s.state.invalidate('用户重新建立虚拟地面', now, false, '手动')
    s.up = []
    s.landmarks?.reset()
  } else s.state.reposition(now)
  s.overlay?.model(null)
  draw(s, now)
}
start.onclick = begin
stop.onclick = () => end()
window.addEventListener('pagehide', () => end('已离开 AR 页面。', '自动'))
$('#toggle').onchange = event => {
  $('#debug').hidden = !event.target.checked
  debug()
}
$('#copy').onclick = async () => {
  if (!latest) return
  const data = JSON.stringify(snapshot(latest))
  try {
    await navigator.clipboard.writeText(data)
    $('#copy').textContent = '已复制'
  } catch {
    window.prompt('请复制匿名统计', data)
  }
}
