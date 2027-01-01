import { Matrix4, Plane, Quaternion, Ray, Vector3 } from 'three'

export const eye = world => new Vector3().setFromMatrixPosition(world)

export function pixels(video) {
  const box = video.getBoundingClientRect()
  const scale = Math.min(box.width / video.videoWidth, box.height / video.videoHeight)
  const width = video.videoWidth * scale, height = video.videoHeight * scale
  return { x: box.left + (box.width - width) / 2, y: box.top + (box.height - height) / 2, width, height }
}

export function observation(world, intrinsics) {
  const inverse = world.clone().invert()
  const { fx, fy, cx, cy } = intrinsics
  return {
    eye: eye(world),
    ray: ({ x, y }) => new Vector3((x - cx) / fx, (cy - y) / fy, -1).transformDirection(world),
    project(point) {
      const { x, y, z } = point.clone().applyMatrix4(inverse)
      return z < 0 ? { x: cx - fx * x / z, y: cy + fy * y / z, depth: -z } : null
    },
  }
}

export function reconstruct(a, b, first, next, focal) {
  const u = first.ray(a), v = next.ray(b)
  const dot = u.dot(v), denominator = 1 - dot * dot
  // Equivalent angular parallax. It does not depend on the monocular map scale.
  if (dot <= 0 || Math.sqrt(denominator) * focal < 2.3) return null
  const baseline = next.eye.clone().sub(first.eye)
  const p = baseline.dot(u), q = baseline.dot(v)
  const t = (p - dot * q) / denominator, s = (dot * p - q) / denominator
  if (t <= 0 || s <= 0) return null
  const point = first.eye.clone().addScaledVector(u, t).lerp(next.eye.clone().addScaledVector(v, s), .5)
  return [[first, a], [next, b]].every(([view, pixel]) => {
    const projected = view.project(point)
    return projected && Math.hypot(projected.x - pixel.x, projected.y - pixel.y) <= 1.35
  }) ? point : null
}

export function placement(point, normal) {
  return new Matrix4().makeRotationFromQuaternion(new Quaternion()
    .setFromUnitVectors(new Vector3(0, 1, 0), normal)).setPosition(point)
}

export function virtualGround(origin, up) {
  const height = .85
  return {
    plane: new Plane().setFromNormalAndCoplanarPoint(up, origin.clone().addScaledVector(up, -height)),
    distance: height, modelSize: .42, source: '固定虚拟地面',
  }
}

export function groundIntersection(surface, view, pixel) {
  const ray = new Ray(view.eye, view.ray(pixel))
  if (surface.plane.normal.dot(ray.direction) >= -.12) return null
  const point = ray.intersectPlane(surface.plane, new Vector3())
  if (!point) return null
  const distance = point.distanceTo(view.eye)
  return distance >= .18 && distance <= 7 ? { point, distance, object: surface } : null
}

