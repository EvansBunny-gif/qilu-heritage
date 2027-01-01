// Copyright 2022 8th Wall, Inc. MIT，见 8thwall-LICENSE.txt。
// 改编自 aframe-world-effects-example/src/tap-place.js，使用 Three.js 世界交点。
import { groundIntersection, pixels } from './geometry.mjs'

export function tapPlaceComponent(ground, video, session, draw, record) {
  const { signal } = session.controller
  const state = session.state
  let press
  const cancel = () => { press = null }

  function intersect(event) {
    if (!session.view || !state.trusted || !state.surface || state.anchor ||
        video.videoWidth !== session.input[0] || video.videoHeight !== session.input[1]) return null
    const rect = pixels(video)
    const x = (event.clientX - rect.x) / rect.width, y = (event.clientY - rect.y) / rect.height
    if (x < 0 || x >= 1 || y < 0 || y >= 1) return null
    const k = session.engine.intrinsics
    const intersection = groundIntersection(state.surface, session.view, { x: x * k.width, y: y * k.height })
    session.tapHint = intersection ? '' : '请将手机稍微朝下，再点击画面下方。'
    if (!intersection) draw(session, performance.now())
    return intersection
  }

  function place(intersection) {
    const touchPoint = intersection.point
    const now = performance.now()
    const anchor = state.place(intersection.object, touchPoint, now)
    if (!anchor) return
    draw(session, now)
    session.asset.then(object => {
      if (signal.aborted || state.anchor !== anchor || !object) return
      try {
        session.overlay.model(anchor, object, intersection.object.modelSize)
        record(session, '展品模型挂载', { anchor: anchor.id })
      } catch (error) {
        session.modelError = ' ' + error.message
      }
      draw(session, performance.now())
    })
  }

  function dragged(event) {
    return Math.hypot(event.clientX - press.x, event.clientY - press.y) > 12
  }
  ground.addEventListener('pointerdown', event => {
    cancel()
    if (!event.isPrimary || event.button !== 0 || !intersect(event)) return
    press = { id: event.pointerId, surface: state.surface, x: event.clientX, y: event.clientY }
    ground.setPointerCapture(event.pointerId)
  }, { signal })
  ground.addEventListener('pointermove', event => {
    if (press?.id === event.pointerId && dragged(event)) cancel()
  }, { signal })
  ground.addEventListener('pointerup', event => {
    if (press?.id !== event.pointerId) return
    const valid = press.surface === state.surface && !dragged(event)
    cancel()
    const intersection = valid && intersect(event)
    if (intersection) place(intersection)
  }, { signal })
  for (const event of ['pointercancel', 'lostpointercapture']) ground.addEventListener(event, cancel, { signal })
  return cancel
}
