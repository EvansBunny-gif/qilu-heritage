let owner

export async function openCamera(video, signal, ended) {
  if (!globalThis.isSecureContext || !globalThis.navigator?.mediaDevices?.getUserMedia) {
    throw new Error('请使用支持摄像头的 Safari 或其他浏览器打开可信 HTTPS。')
  }
  if (owner) throw new Error('摄像头正在启动或被占用，请稍后重试。')
  const lease = owner = {}
  let stream
  const close = () => {
    stream?.getTracks().forEach(track => track.stop())
    if (video.srcObject === stream) {
      video.pause()
      video.srcObject = null
    }
    if (owner === lease) owner = null
  }
  signal.addEventListener('abort', close, { once: true })
  try {
    stream = await navigator.mediaDevices.getUserMedia({
      video: { facingMode: { exact: 'environment' }, width: { ideal: 1280 }, height: { ideal: 720 } },
      audio: false,
    })
    signal.throwIfAborted()
    const track = stream.getVideoTracks()[0]
    if (!track || track.readyState === 'ended') throw new Error('未收到有效后置摄像头视频流。')
    track.addEventListener('ended', ended, { signal })
    video.srcObject = stream
    await video.play()
    signal.throwIfAborted()
    return track
  } catch (error) {
    close()
    if (owner === lease) owner = null
    throw error
  }
}

export function cameraError(error) {
  return ({
    NotAllowedError: '请在 Safari 网站设置中允许摄像头，然后重试。',
    NotFoundError: '未找到摄像头。',
    OverconstrainedError: '未找到可用的后置摄像头。',
    NotReadableError: '摄像头可能被占用，请关闭其他相机应用后重试。',
  })[error.name] ?? error.message
}

function frameCount(video) {
  const quality = video.getVideoPlaybackQuality?.()
  return quality ? quality.totalVideoFrames - quality.droppedVideoFrames : video.webkitDecodedFrameCount
}

export function videoFrames(video, track, signal, accept, interrupt, note) {
  let callback, raf, last = performance.now(), presented = -1, media = -1, decoded = frameCount(video)
  let mode = video.requestVideoFrameCallback ? 'video' : 'counter'
  let stopped = false, blocked
  const reason = () => document.hidden ? '页面进入后台' : track.muted ? '摄像头轨道静音' :
    video.paused ? '视频暂停' : video.readyState < 2 ? '等待视频数据' : ''
  const block = why => {
    if (why && why !== blocked) interrupt(why)
    if (why) blocked = why
  }
  function sample(now, mediaTime) {
    const why = reason()
    if (why) return block(why)
    blocked = null
    last = now
    accept(now, mediaTime)
  }
  function receive(_, metadata) {
    if (stopped || mode !== 'video') return
    const frame = metadata?.presentedFrames, time = metadata?.mediaTime
    if (!Number.isFinite(frame) && !Number.isFinite(time)) switchMode('视频回调缺少帧标识')
    else {
      if (Number.isFinite(frame) ? frame > presented : time > media) {
        if (Number.isFinite(frame)) presented = frame
        if (Number.isFinite(time)) media = time
        decoded = frameCount(video)
        sample(performance.now(), time)
      }
      if (!stopped && mode === 'video') callback = video.requestVideoFrameCallback(receive)
    }
  }
  function poll() {
    if (stopped) return
    const count = frameCount(video)
    if (Number.isFinite(count) && count > (decoded ?? -1)) {
      decoded = count
      sample(performance.now(), null)
    }
    if (!stopped) raf = requestAnimationFrame(poll)
  }
  function switchMode(why) {
    if (mode !== 'video') return
    mode = 'counter'
    // Do not process the frame already visible when abandoning the callback.
    decoded = frameCount(video)
    video.cancelVideoFrameCallback?.(callback)
    note(why)
    raf = requestAnimationFrame(poll)
  }
  if (mode === 'video') callback = video.requestVideoFrameCallback(receive)
  else raf = requestAnimationFrame(poll)
  const watcher = setInterval(() => {
    const age = performance.now() - last
    block(reason() || (age > 600 ? '视频新帧超时' : ''))
    if (!reason() && age > 600 && frameCount(video) > (decoded ?? -1)) switchMode('视频回调超时，改用解码帧序号')
  }, 120)
  for (const [target, event] of [[document, 'visibilitychange'], [track, 'mute'],
    [video, 'pause'], [video, 'waiting']]) target.addEventListener(event, () => block(reason()), { signal })
  signal.addEventListener('abort', () => {
    stopped = true
    clearInterval(watcher)
    video.cancelVideoFrameCallback?.(callback)
    cancelAnimationFrame(raf)
  }, { once: true })
}

export function gravity(signal, note) {
  let reading, orientation
  const permission = window.DeviceMotionEvent?.requestPermission?.()
  permission?.then(note, () => note('error'))
  // iOS 与其他浏览器的加速度符号可能不同。使用设备俯仰和侧倾来校对竖直方向。
  window.addEventListener('deviceorientation', event => {
    if (![event.beta, event.gamma].every(Number.isFinite)) return
    const beta = event.beta * Math.PI / 180, gamma = event.gamma * Math.PI / 180
    orientation = { time: performance.now(), up: [-Math.sin(gamma) * Math.cos(beta),
      Math.sin(beta), Math.cos(gamma) * Math.cos(beta)] }
  }, { signal })
  window.addEventListener('devicemotion', event => {
    const a = event.accelerationIncludingGravity, b = event.acceleration
    if (!a || ![a.x, a.y, a.z].every(Number.isFinite)) return
    const linear = b && [b.x, b.y, b.z].every(Number.isFinite)
    if (linear && Math.hypot(b.x, b.y, b.z) > 2.4) return
    const vector = [a.x - (linear ? b.x : 0), a.y - (linear ? b.y : 0), a.z - (linear ? b.z : 0)]
    if (Math.abs(Math.hypot(...vector) - 9.81) > 1.6) return
    if (orientation && performance.now() - orientation.time < 250) {
      const dot = vector.reduce((sum, value, i) => sum + value * orientation.up[i], 0)
      if (Math.abs(dot) < .94 * Math.hypot(...vector)) return
      if (dot < 0) for (let i = 0; i < 3; i++) vector[i] *= -1
    }
    const angle = (screen.orientation?.angle ?? window.orientation ?? 0) * Math.PI / 180
    const [x, y, z] = vector
    reading = { vector: [x * Math.cos(angle) - y * Math.sin(angle), x * Math.sin(angle) + y * Math.cos(angle), z],
      angle, time: performance.now() }
  }, { signal })
  return now => reading && now - reading.time < 350 &&
    reading.angle === (screen.orientation?.angle ?? window.orientation ?? 0) * Math.PI / 180 ? reading : null
}
