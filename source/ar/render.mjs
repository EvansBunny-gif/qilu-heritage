import * as T from 'three'
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js'
import { calibrate } from '../pose.mjs'
import { pixels } from './geometry.mjs'

export function disposeModel(node) {
  const resources = new Set()
  node?.traverse(object => {
    if (object.geometry) resources.add(object.geometry)
    for (const material of [].concat(object.material ?? [])) {
      resources.add(material)
      for (const value of Object.values(material)) if (value?.isTexture) resources.add(value)
    }
  })
  resources.forEach(resource => resource.dispose())
}

export async function loadExhibit(id, catalog, signal) {
  if (!id) return new T.Mesh(new T.BoxGeometry(1, 1, 1), new T.MeshStandardMaterial({ color: 0xff903d }))
  if (!catalog || !/^[1-9][0-9]{0,9}$/.test(id)) throw new Error('展品编号无效')
  const site = new URL('../', document.baseURI)
  const read = async (url) => {
    const response = await fetch(url, { signal })
    if (!response.ok) throw new Error('展品资源读取失败')
    return response
  }
  const listing = await (await read(catalog === 'pages' ? new URL('catalog-snapshot.json', site)
    : new URL('/api/exhibits/' + id, site))).json()
  const exhibit = catalog === 'pages' ? listing.data?.exhibits?.find(item => String(item.exhibit_id) === id)
    : listing.data
  if (!exhibit?.ar_enabled || !exhibit.model_url || !exhibit.license) throw new Error('此展品还没有可用于 AR 的模型')
  const source = exhibit.model_url.startsWith('/') && !exhibit.model_url.startsWith('//')
    ? new URL(exhibit.model_url.slice(1), site) : new URL(exhibit.model_url)
  if (source.protocol !== 'https:' && source.origin !== site.origin) throw new Error('模型来源需要 HTTPS')
  const bytes = await (await read(source)).arrayBuffer()
  signal.throwIfAborted()
  const gltf = await new Promise((resolve, reject) => new GLTFLoader().parse(bytes, new URL('.', source).href, resolve, reject))
  if (signal.aborted) {
    disposeModel(gltf.scene)
    signal.throwIfAborted()
  }
  return gltf.scene
}

export function overlay(stage, video, k) {
  const renderer = new T.WebGLRenderer({ alpha: true, antialias: true })
  const camera = new T.PerspectiveCamera()
  camera.matrixAutoUpdate = false
  calibrate(camera, k)
  const scene = new T.Scene(), root = new T.Group(), model = new T.Group()
  root.matrixAutoUpdate = false
  root.add(model)
  const light = new T.DirectionalLight(0xfff3d6, 1.3)
  light.position.set(3, 5, 2)
  scene.add(root, light, new T.HemisphereLight(0xffffff, 0x835130, .85))
  renderer.domElement.setAttribute('aria-hidden', 'true')
  stage.append(renderer.domElement)
  function resize() {
    if (!video.videoWidth || !video.videoHeight) return
    const rect = pixels(video)
    const width = Math.max(1, Math.round(rect.width)), height = Math.max(1, Math.round(rect.height))
    renderer.setPixelRatio(Math.min(devicePixelRatio || 1, 2))
    renderer.setSize(width, height, false)
    Object.assign(renderer.domElement.style, {
      width: rect.width + 'px', height: rect.height + 'px', margin: 'auto', objectFit: 'fill', pointerEvents: 'none',
    })
  }
  const resizeObserver = new ResizeObserver(resize)
  resizeObserver.observe(video)
  resize()
  let anchorId
  const frustum = new T.Frustum()
  return {
    model(anchor, object, span) {
      model.clear()
      anchorId = anchor?.id
      if (!anchor || !object) return
      const box = new T.Box3().setFromObject(object)
      const center = box.getCenter(new T.Vector3())
      const size = box.getSize(new T.Vector3())
      const extent = Math.max(size.x, size.y, size.z)
      if (!Number.isFinite(extent) || extent <= 0) throw new Error('展品模型没有有效边界')
      const scale = span / extent
      model.scale.setScalar(scale)
      model.position.set(-center.x * scale, -box.min.y * scale, -center.z * scale)
      model.add(object)
      root.matrix.copy(anchor.matrix)
      root.matrixWorldNeedsUpdate = true
    },
    draw(world, anchor) {
      root.visible = Boolean(world && anchor && anchor.id === anchorId && model.children.length)
      if (world) {
        camera.matrix.copy(world)
        camera.matrixWorldNeedsUpdate = true
        camera.updateMatrixWorld(true)
        frustum.setFromProjectionMatrix(new T.Matrix4().multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse))
        if (root.visible) {
          root.updateMatrixWorld(true)
          root.visible = frustum.intersectsBox(new T.Box3().setFromObject(root))
        }
      }
      renderer.render(scene, camera)
      return root.visible
    },
    close() {
      resizeObserver.disconnect()
      model.clear()
      renderer.domElement.remove()
      renderer.dispose()
      renderer.forceContextLoss()
    },
  }
}
