import { cameraWorld } from '../pose.mjs'

export async function alvaEngine(url, width, height) {
  const { AlvaAR } = await import(/* @vite-ignore */ url)
  const tracker = await AlvaAR.Initialize(width, height, 45)
  let map = 1
  return {
    intrinsics: tracker.intrinsics,
    sample(frame) {
      // The public JS wrapper discards native status 2. Read the same binding and
      // buffer directly so a genuine coordinate-system change reaches the session.
      tracker.memImg.write(frame.data)
      const status = tracker.system.findCameraPose(tracker.memImg.heap.byteOffset, tracker.memCam.ptr)
      if (status === 2) return { map: ++map, world: null, reason: 'AlvaAR 原生地图重建' }
      const pose = status === 1 ? tracker.memCam.read(16) : null
      return { map, world: pose ? cameraWorld(pose) : null, reason: '空位姿' }
    },
    close() {
      tracker.system.delete()
      // Each upstream instance owns its WASM heap.
    },
  }
}
