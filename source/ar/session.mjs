import { Quaternion, Vector3 } from 'three'
import { eye, placement } from './geometry.mjs'

export const recoveryLimit = 12000

function rigid(matrix) {
  if (!matrix?.elements.every(Number.isFinite)) return false
  const [x, y, z] = [0, 1, 2].map(i => new Vector3().setFromMatrixColumn(matrix, i))
  return [x, y, z].every(axis => Math.abs(axis.lengthSq() - 1) < .06) &&
    Math.max(Math.abs(x.dot(y)), Math.abs(y.dot(z)), Math.abs(z.dot(x))) < .05 &&
    x.cross(y).dot(z) > .93
}

function plausible(previous, world, time, velocity) {
  if (!previous) return true
  const seconds = Math.max(.012, Math.min(.35, (time - previous.time) / 1000))
  const angle = new Quaternion().setFromRotationMatrix(previous.world)
    .angleTo(new Quaternion().setFromRotationMatrix(world))
  const delta = eye(world).sub(eye(previous.world))
  // AlvaAR 的初始化平移基线约为一个地图单位，虚拟地面高度只控制显示比例。
  // 用实际位移与短期预测的较小残差容纳急停，限制预测的外推距离。
  const predicted = velocity?.clone().multiplyScalar(seconds).clampLength(0, .35)
  const residual = predicted ? Math.min(delta.length(), delta.clone().sub(predicted).length()) : delta.length()
  return angle < .1 + 4 * seconds && residual < Math.min(1.2, .37 + 8 * seconds)
}

export class PlacementSession {
  serial = 0
  destruction = 0
  constructor(id, report = () => {}) {
    this.id = id
    this.report = (event, time, details) => report({
      event, time, session: id, map: this.map, plane: this.surface?.id,
      anchor: this.anchor?.id, ...details,
    })
  }

  get trusted() { return Boolean(this.last && !this.gap && !this.requiresRescan) }

  interrupt(reason, time) {
    if (this.requiresRescan || !this.last) return
    if (this.gap) {
      this.gap.pending = null
      return
    }
    this.gap = { since: time, reason }
    this.report('隐藏', time, { reason })
  }

  tick(time) {
    if (this.gap && (this.surface || this.anchor) && time - this.gap.since >= recoveryLimit) {
      this.invalidate('未能验证原地图几何', time, true)
    }
  }

  update({ map, world, reason }, time, verify) {
    this.tick(time)
    if (this.map != null && map !== this.map) {
      this.invalidate(reason || '地图坐标系改变', time, Boolean(this.requiresRescan || this.surface || this.anchor))
      this.map = map
      this.report('地图代次变化', time)
      return false
    }
    this.map = map
    if (this.requiresRescan) return false
    if (!rigid(world)) {
      this.interrupt(world ? '非法位姿矩阵' : reason || '空位姿', time)
      if (this.gap) this.gap.pending = null
      return false
    }
    if (!this.gap && !plausible(this.last, world, time, this.velocity)) {
      this.interrupt('位姿突跳', time)
      return false
    }
    if (this.gap) {
      const gap = this.gap
      const evidence = this.surface ? verify?.(this.surface, world) : { passed: true, scanOnly: true }
      if (!evidence?.passed) {
        gap.pending = null
        if (evidence) this.report('恢复证据不足', time, evidence)
        return false
      }
      if (!gap.pending || !plausible(gap.pending, world, time)) {
        gap.pending = { world: world.clone(), time }
        return false
      }
      // A second independent image must agree with the last candidate and landmark check.
      this.report('恢复', time, { ...evidence, reason: gap.reason, hiddenMs: time - gap.since })
      this.gap = null
      this.last = null
      this.velocity = null
    }
    if (this.last && time > this.last.time) {
      const measured = eye(world).sub(eye(this.last.world)).multiplyScalar(1000 / (time - this.last.time))
      this.velocity = this.velocity?.lerp(measured, .35) ?? measured
    }
    this.last = { world: world.clone(), time }
    return true
  }

  lock(surface, time) {
    if (!this.trusted || this.surface) return false
    this.surface = { ...surface, id: this.id + '-P' + ++this.serial, map: this.map }
    this.report('锁定平面', time, { source: surface.source, normal: surface.plane.normal.toArray(),
      constant: surface.plane.constant })
    return true
  }

  place(surface, point, time) {
    if (!this.trusted || this.anchor || !surface || this.surface !== surface) return null
    this.anchor = { id: this.id + '-A' + ++this.serial, map: this.map,
      matrix: placement(point, surface.plane.normal) }
    this.report('放置', time, { matrix: this.anchor.matrix.toArray() })
    return this.anchor
  }

  invalidate(reason, time, requiresRescan = false, source = '自动') {
    if (this.anchor) this.destruction++
    this.report('失效', time, { reason, source, destruction: this.destruction,
      hiddenMs: this.gap ? time - this.gap.since : 0 })
    this.last = this.gap = this.velocity = this.surface = this.anchor = null
    this.requiresRescan = requiresRescan ? reason : null
  }

  reposition(time) {
    if (!this.trusted || !this.anchor) return
    this.destruction++
    this.report('重新放置', time, { source: '手动', destruction: this.destruction })
    this.anchor = null
  }
}
