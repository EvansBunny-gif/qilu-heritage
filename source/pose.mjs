import { Matrix4 } from 'three'

// utils.cpp 按行写 R，末组单独写 t。相机与世界都从右下前换到右上后。
export function cameraWorld(p, out = new Matrix4()) {
  return out.set(
    p[0], -p[1], -p[2], p[12],
    -p[4], p[5], p[6], -p[13],
    -p[8], p[9], p[10], -p[14],
    0, 0, 0, 1)
}

export function calibrate(camera, {width, height, fx, fy, cx, cy, near, far}) {
  camera.near = near
  camera.far = far
  camera.projectionMatrix.makePerspective(
    -cx * near / fx, (width - cx) * near / fx,
    cy * near / fy, (cy - height) * near / fy, near, far)
  camera.projectionMatrixInverse.copy(camera.projectionMatrix).invert()
}
