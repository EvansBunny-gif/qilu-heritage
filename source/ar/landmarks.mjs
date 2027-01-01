import { observation, reconstruct } from './geometry.mjs'

const radius = 3
const count = (radius * 2 + 1) ** 2

export function grayscale({ width, height, data }) {
  const step = Math.max(1, Math.ceil(Math.max(width, height) / 320))
  const w = Math.floor(width / step), h = Math.floor(height / step)
  const values = new Float32Array(w * h)
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    let value = 0
    for (let dy = 0; dy < step; dy++) for (let dx = 0; dx < step; dx++) {
      const j = 4 * ((y * step + dy) * width + x * step + dx)
      value += .299 * data[j] + .587 * data[j + 1] + .114 * data[j + 2]
    }
    values[y * w + x] = value / (step * step)
  }
  return { width: w, height: h, step, values }
}

function imageCalibration(k, image) {
  const step = image.step || 1
  return { ...k, width: image.width, height: image.height,
    fx: k.fx / step, fy: k.fy / step,
    cx: (k.cx - (step - 1) / 2) / step, cy: (k.cy - (step - 1) / 2) / step }
}

function patch(image, x, y) {
  const { width, height, values } = image
  if (x < radius || y < radius || x >= width - radius || y >= height - radius) return null
  const samples = new Float32Array(count)
  let sum = 0, energy = 0, i = 0
  for (let dy = -radius; dy <= radius; dy++) for (let dx = -radius; dx <= radius; dx++) {
    const value = values[(y + dy) * width + x + dx]
    samples[i++] = value
    sum += value
    energy += value * value
  }
  const variance = energy - sum ** 2 / count
  if (variance < count * 3) return null
  const mean = sum / count, denominator = Math.sqrt(variance)
  return samples.map(value => (value - mean) / denominator)
}

function match(template, image, at, window = 6) {
  if (!template || !at) return null
  const { width, height, values } = image
  const candidates = []
  const cx = Math.round(at.x), cy = Math.round(at.y)
  let best
  for (let y = Math.max(radius, cy - window); y <= Math.min(height - radius - 1, cy + window); y++) {
    for (let x = Math.max(radius, cx - window); x <= Math.min(width - radius - 1, cx + window); x++) {
      let sum = 0, energy = 0, dot = 0, i = 0
      for (let dy = -radius; dy <= radius; dy++) for (let dx = -radius; dx <= radius; dx++) {
        const value = values[(y + dy) * width + x + dx]
        sum += value
        energy += value * value
        dot += template[i++] * value
      }
      const variance = energy - sum ** 2 / count
      if (variance < count * 3) continue
      const score = dot / Math.sqrt(variance)
      if (score < .79) continue
      const point = { x, y, score }
      candidates.push(point)
      if (!best || score > best.score) best = point
    }
  }
  return best && !candidates.some(p => best.score - p.score < .045 &&
    Math.hypot(p.x - best.x, p.y - best.y) > 2) ? best : null
}

function seed(image, existing) {
  const { width, height, values } = image
  const points = []
  for (let row = 0; row < 6; row++) for (let col = 0; col < 7; col++) {
    let best = 8, pixel
    for (let y = Math.ceil(height * (.19 + row * .11)); y < height * (.30 + row * .11); y += 2) {
      for (let x = Math.ceil(width * (.15 + col * .10)); x < width * (.25 + col * .10); x += 2) {
        if (x < 5 || y < 5 || x >= width - 5 || y >= height - 5) continue
        let xx = 0, yy = 0, xy = 0
        for (let dy = -2; dy <= 2; dy++) for (let dx = -2; dx <= 2; dx++) {
          const i = (y + dy) * width + x + dx
          const gx = values[i + 1] - values[i - 1], gy = values[i + width] - values[i - width]
          xx += gx * gx
          yy += gy * gy
          xy += gx * gy
        }
        const score = (xx + yy - Math.hypot(xx - yy, 2 * xy)) / 50
        if (score <= best || existing.some(p => Math.hypot(x - p.x, y - p.y) < 8)) continue
        best = score
        pixel = { x, y }
      }
    }
    if (pixel && patch(image, pixel.x, pixel.y)) points.push(pixel)
  }
  return points
}

export class LandmarkMap {
  constructor(k) {
    this.k = k
    this.reset()
  }

  reset() {
    this.breakTrack()
    this.reference = null
    this.views = []
    this.savedAt = -Infinity
  }

  breakTrack() {
    this.tracks = []
    this.previous = null
  }

  update(image, world, time) {
    const k = imageCalibration(this.k, image), view = observation(world, k)
    const rows = []
    if (this.previous) {
      const previous = this.previous
      this.tracks = this.tracks.flatMap(track => {
        if (time - track.born > 2400) return []
        const distant = previous.view.eye.clone().addScaledVector(previous.view.ray(track.pixel), 10000)
        const next = match(patch(previous.image, track.pixel.x, track.pixel.y), image, view.project(distant), 10)
        const back = next && match(patch(image, next.x, next.y), previous.image, track.pixel, 4)
        if (!back || Math.hypot(back.x - track.pixel.x, back.y - track.pixel.y) > 1.4) return []
        const point = reconstruct(track.origin, next, track.view, view, Math.min(k.fx, k.fy))
        if (point) {
          const prior = track.point
          if (prior && time - prior.time >= 85) {
            const expected = view.project(prior.point)
            if (expected && Math.hypot(expected.x - next.x, expected.y - next.y) <= 1.8 &&
                prior.point.distanceTo(point) <= expected.depth * .07) {
              rows.push({ point: prior.point.clone().lerp(point, .5), template: patch(image, next.x, next.y) })
            } else track.point = { point, time }
          } else if (!prior) track.point = { point, time }
        }
        track.pixel = next
        return [track]
      })
    }
    if (this.tracks.length < 40) {
      const locations = seed(image, this.tracks.map(track => track.pixel))
      for (const pixel of locations.slice(0, 40 - this.tracks.length)) {
        this.tracks.push({ born: time, view, origin: pixel, pixel })
      }
    }
    this.previous = { image, view }
    // 缺少三角化基线时，保存最近可信画面的稀疏方向参考，供原视角恢复。
    const bearings = this.tracks.flatMap(({ pixel }) => {
      const template = patch(image, pixel.x, pixel.y)
      return template ? [{ direction: view.ray(pixel), template }] : []
    })
    if (bearings.length >= 12) this.reference = { eye: view.eye, bearings }
    if (rows.length >= 8 && time - this.savedAt >= 550) {
      this.views.push(rows.slice(0, 28))
      // Preserve the original view as well as recent ones for a look back.
      if (this.views.length > 4) this.views.splice(1, 1)
      this.savedAt = time
    }
    return { tracks: this.tracks.length, points: rows.length, witnessViews: this.views.length,
      bearings: this.reference?.bearings.length ?? 0 }
  }

  verify(image, world) {
    const view = observation(world, imageCalibration(this.k, image))
    let best = { passed: false, visible: 0, matched: 0, spread: false }
    const groups = this.views.map(points => ({ points, method: '三视图重投影' }))
    if (!groups.length && this.reference && view.eye.distanceTo(this.reference.eye) < .012) {
      // 仅在光心几乎重合时，原相机射线可直接按新旋转重投影，不能用它验证大幅平移。
      groups.push({ method: '原视角方向重投影', points: this.reference.bearings.map(({ direction, template }) =>
        ({ point: view.eye.clone().add(direction), template })) })
    }
    for (const { points, method } of groups) {
      const nearView = method === '原视角方向重投影'
      const matches = []
      let visible = 0
      for (const { point, template } of points) {
        const p = view.project(point)
        if (!p || p.x < 8 || p.y < 8 || p.x >= image.width - 8 || p.y >= image.height - 8) continue
        visible++
        const found = match(template, image, p, 5)
        if (found?.score >= (nearView ? .9 : .84) &&
            Math.hypot(found.x - p.x, found.y - p.y) <= (nearView ? 1.6 : 2.5)) matches.push(found)
      }
      const spread = matches.some(a => matches.some(b => Math.abs(a.x - b.x) >= image.width * .1 &&
        Math.abs(a.y - b.y) >= image.height * .08))
      const required = nearView ? Math.max(10, Math.ceil(visible * .75)) : Math.max(5, Math.ceil(visible * .6))
      if (spread && matches.length >= required) {
        return { passed: true, visible, matched: matches.length, spread, method }
      }
      if (matches.length > best.matched || (!best.matched && visible > best.visible)) {
        best = { passed: false, visible, matched: matches.length, spread }
      }
    }
    return best
  }
}

