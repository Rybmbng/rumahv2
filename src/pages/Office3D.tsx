import { Canvas, useFrame, useLoader, useThree } from '@react-three/fiber'
import { forwardRef, useEffect, useImperativeHandle, useMemo, useRef, useState, type MutableRefObject } from 'react'
import * as THREE from 'three'
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js'
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js'
import * as SkeletonUtils from 'three/examples/jsm/utils/SkeletonUtils.js'
import { officeStateBadge } from '../office-state.ts'
import { agentLook } from '../agents.ts'
import { clampTarget, createLayout, FLOOR_3_HEIGHT, FLOOR_HEIGHT, floorOf, GAME_ROOM, idlePlan, placementFor, walkPath3, type Floor, type OfficeLayout, type Placement, type Vec3 } from '../office3d-layout.ts'
import { Environment } from '../scene3d/environment.tsx'
import { screenKindFor } from '../scene3d/textures.ts'
import { WorkDesk } from '../scene3d/props.tsx'
import { TvOverlay3D } from '../TvOverlay3D.tsx'
import type { OfficeStation } from '../types.ts'

// 3D view of the same Office snapshot the 2D view renders. Positions come from each station's
// room, roomPosition and seat, so the 3D office shows exactly the states the server derived.

type Registry<T> = MutableRefObject<Map<string, T>>

/** Ground-floor spots outside the building (gang, sidewalk, yard) stay in view from lantai 2. */
function outdoors(x: number, z: number, layout: OfficeLayout): boolean {
  const { minX, maxX, maxZ } = layout.building
  const inGameRoom = x > GAME_ROOM.minX && x < GAME_ROOM.maxX && z > GAME_ROOM.minZ && z < GAME_ROOM.maxZ
  return x < minX || z > maxZ || (x > maxX && !inGameRoom)
}

function Character({ station, placement, layout, floor, onSelect, anchor }: { station: OfficeStation; placement: Placement; layout: OfficeLayout; floor: Floor; onSelect: (station: OfficeStation, trigger: HTMLElement | null) => void; anchor: (object: THREE.Object3D | null) => void }) {
  const root = useRef<THREE.Group>(null)
  const body = useRef<THREE.Group>(null)
  const gltf = useLoader(GLTFLoader, '/assets/model/Thanh.glb')
  const colors = useMemo(() => agentLook(station.id), [station.id])
  const scene = useMemo(() => {
    const clone = SkeletonUtils.clone(gltf.scene) as THREE.Group
    clone.traverse((object) => {
      if (!(object instanceof THREE.Mesh)) return
      object.material = Array.isArray(object.material)
        ? object.material.map((material) => material.clone())
        : object.material.clone()
    })
    return clone
  }, [gltf])
  const bones = useRef<Record<string, THREE.Bone>>({})
  const bindPose = useRef<Record<string, { x: number; y: number; z: number }>>({})
  useEffect(() => {
    const map: Record<string, THREE.Bone> = {}
    const bind: Record<string, { x: number; y: number; z: number }> = {}
    scene.traverse((o) => {
      if ('isBone' in o && (o as { isBone?: boolean }).isBone) {
        const bone = o as THREE.Bone
        map[o.name] = bone
        bind[o.name] = { x: bone.rotation.x, y: bone.rotation.y, z: bone.rotation.z }
      }
    })
    // Ready Player Me ships an A-pose (arms spread). Correct to a natural
    // arms-at-sides rest pose so the default stance is not "membentang".
    const leftArm = map['LeftArm']
    const rightArm = map['RightArm']
    if (leftArm) { leftArm.rotation.x += 0.35; leftArm.rotation.z -= 0.45 }
    if (rightArm) { rightArm.rotation.x += 0.35; rightArm.rotation.z += 0.45 }
    if (leftArm) bind['LeftArm'] = { x: leftArm.rotation.x, y: leftArm.rotation.y, z: leftArm.rotation.z }
    if (rightArm) bind['RightArm'] = { x: rightArm.rotation.x, y: rightArm.rotation.y, z: rightArm.rotation.z }
    bones.current = map
    bindPose.current = bind
    scene.traverse((o) => {
      if (!(o instanceof THREE.Mesh)) return
      o.castShadow = true
      o.receiveShadow = true
      const material = Array.isArray(o.material) ? o.material : [o.material]
      const color = o.name.includes('Outfit_Top') ? colors.shirt
        : o.name.includes('Outfit_Bottom') || o.name.includes('Footwear') ? colors.pants
          : o.name.includes('Hair') ? colors.hair
            : o.name.includes('Head') || o.name.includes('Body') || o.name.includes('Skin') ? colors.skin
              : undefined
      if (color) material.forEach((part) => { if ('color' in part) (part as THREE.MeshStandardMaterial).color.set(color) })
    })
    if (station.state === 'Offline') {
      scene.traverse((o) => {
        if ('isMesh' in o && (o as { isMesh?: boolean }).isMesh) {
          const mesh = o as THREE.Mesh & { material: THREE.Material | THREE.Material[] }
          const mats = Array.isArray(mesh.material) ? mesh.material : [mesh.material]
          mats.forEach((m) => {
            const mat = m as THREE.MeshStandardMaterial
            if (mat && mat.color) mat.color.set('#7b7f7d')
          })
        }
      })
    }
  }, [colors, scene, station.state])
  // Unique seed per agent for varied idle timing
  const idleSeed = useMemo(() => (station.id.split('').reduce((a, c) => a + c.charCodeAt(0), 0) % 1000) / 1000, [station.id])
  const unknown = station.state === 'Unknown'
  // Only the first placement is applied as a prop; later changes are walked to via the aisle.
  const [start] = useState<Vec3>(() => placement.position)
  const path = useRef<THREE.Vector3[]>([])
  const destination = placement.position.join(',')
  useEffect(() => {
    const group = root.current
    if (!group) return
    path.current = walkPath3([group.position.x, group.position.y, group.position.z], placement.position, layout).map(([px, py, pz]) => new THREE.Vector3(px, py, pz))
    // placement.position is captured through `destination`.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [destination])

  useFrame((state, delta) => {
    const group = root.current
    if (!group) return
    const time = state.clock.elapsedTime
    const smooth = 1 - Math.exp(-delta * 8)
    const next = path.current[0]
    let walking = false
    if (next) {
      const toNext = next.clone().sub(group.position)
      const distance = toNext.length()
      if (distance < 0.04) {
        group.position.copy(next)
        path.current.shift()
      } else {
        walking = true
        group.position.addScaledVector(toNext, Math.min(1, delta * 2.6 / distance))
        if (Math.hypot(toNext.x, toNext.z) > 0.01) {
          const heading = Math.atan2(toNext.x, toNext.z)
          group.rotation.y += Math.atan2(Math.sin(heading - group.rotation.y), Math.cos(heading - group.rotation.y)) * smooth
        }
      }
    }
    // Only the floor in view is drawn; from lantai 2 the agents outside on the ground stay visible.
    const onFloor1 = group.position.y <= FLOOR_HEIGHT / 2
    const onFloor2 = group.position.y > FLOOR_HEIGHT / 2 && group.position.y <= FLOOR_HEIGHT
    const onFloor3 = group.position.y > FLOOR_HEIGHT
    const show = floor === 1 ? onFloor1 || outdoors(group.position.x, group.position.z, layout)
      : floor === 2 ? onFloor2 || outdoors(group.position.x, group.position.z, layout)
      : onFloor3 || outdoors(group.position.x, group.position.z, layout)
    group.visible = show
    if (!walking) group.rotation.y += Math.atan2(Math.sin(placement.facing - group.rotation.y), Math.cos(placement.facing - group.rotation.y)) * smooth
    const swing = walking ? Math.sin(time * 10) * 0.6 : 0
    const arrived = !walking && path.current.length === 0
    const lying = arrived && placement.pose === 'lie'
    const onFloor = arrived && placement.pose === 'floor'
    // In bed (or the hammock) the body lines up with it exactly, not wherever the walk left it.
    if (lying) group.rotation.y = placement.facing
    const seated = !walking && (placement.seated || onFloor)
    const typing = !walking && station.state === 'Working'
    const talking = !walking && station.state === 'Collaborating'
    const isIdle = station.state === 'Idle' && !walking && !lying && !seated
    const b = bones.current
    const bp = bindPose.current
    const B = (name: string) => bp[name] ?? { x: 0, y: 0, z: 0 }
    const leftUpLeg = b['LeftUpLeg']
    const rightUpLeg = b['RightUpLeg']
    const leftArmBone = b['LeftArm']
    const rightArmBone = b['RightArm']
    const hips = b['Hips']
    const neck = b['Neck']
    const spine2 = b['Spine2']
    if (leftUpLeg && rightUpLeg) {
      const bL = B('LeftUpLeg'), bR = B('RightUpLeg')
      const tL = bL.x + (lying ? 0 : seated ? -Math.PI / 2.2 : swing)
      const tR = bR.x + (lying ? 0 : seated ? -Math.PI / 2.2 : -swing)
      leftUpLeg.rotation.x += (tL - leftUpLeg.rotation.x) * smooth
      rightUpLeg.rotation.x += (tR - rightUpLeg.rotation.x) * smooth
    }
    if (leftArmBone && rightArmBone) {
      const bLA = B('LeftArm'), bRA = B('RightArm')
      const LERP = smooth
      if (isIdle) {
        const fidgetTime = time + idleSeed * 7
        const leftFidget = Math.sin(fidgetTime * 2.7) * 0.08 + Math.sin(fidgetTime * 1.1) * 0.03
        const rightFidget = Math.sin(fidgetTime * 3.3) * 0.07 + Math.cos(fidgetTime * 1.6) * 0.02
        const txL = bLA.x - 0.2 + leftFidget
        const txR = bRA.x - 0.2 + rightFidget
        const tyL = bLA.y + Math.sin(fidgetTime * 0.9 + 0.3) * 0.04
        const tyR = bRA.y + Math.sin(fidgetTime * 0.9) * 0.04
        leftArmBone.rotation.x += (txL - leftArmBone.rotation.x) * LERP
        rightArmBone.rotation.x += (txR - rightArmBone.rotation.x) * LERP
        leftArmBone.rotation.y += (tyL - leftArmBone.rotation.y) * LERP
        rightArmBone.rotation.y += (tyR - rightArmBone.rotation.y) * LERP
        leftArmBone.rotation.z += (bLA.z - leftArmBone.rotation.z) * LERP
        rightArmBone.rotation.z += (bRA.z - rightArmBone.rotation.z) * LERP
      } else {
        const reviewing = !walking && station.state === 'Reviewing'
        let txL: number, txR: number, tyL: number, tyR: number, tzL: number, tzR: number
        if (lying) {
          txL = bLA.x; txR = bRA.x; tyL = bLA.y; tyR = bRA.y; tzL = bLA.z; tzR = bRA.z
        } else if (walking) {
          txL = bLA.x - swing; txR = bRA.x + swing; tyL = bLA.y; tyR = bRA.y; tzL = bLA.z; tzR = bRA.z
        } else if (typing) {
          txL = bLA.x - 1.1 + Math.sin(time * 14) * 0.12
          txR = bRA.x - 1.1 + Math.cos(time * 14) * 0.12
          tyL = bLA.y; tyR = bRA.y; tzL = bLA.z; tzR = bRA.z
        } else if (reviewing) {
          txL = bLA.x - 0.6 + Math.sin(time * 0.8) * 0.05
          txR = bRA.x - 1.3 + Math.sin(time * 1.2) * 0.08
          tyL = bLA.y + 0.3; tyR = bRA.y - 0.2; tzL = bLA.z; tzR = bRA.z
        } else if (talking) {
          txL = bLA.x - 0.4 + Math.sin(time * 3) * 0.3
          txR = bRA.x + 0.2 + Math.sin(time * 2.5 + 1) * 0.25
          tyL = bLA.y + Math.sin(time * 1.8) * 0.15
          tyR = bRA.y - Math.sin(time * 1.8) * 0.15
          tzL = bLA.z; tzR = bRA.z
        } else {
          txL = bLA.x; txR = bRA.x; tyL = bLA.y; tyR = bRA.y; tzL = bLA.z; tzR = bRA.z
        }
        leftArmBone.rotation.x += (txL - leftArmBone.rotation.x) * LERP
        rightArmBone.rotation.x += (txR - rightArmBone.rotation.x) * LERP
        leftArmBone.rotation.y += (tyL - leftArmBone.rotation.y) * LERP
        rightArmBone.rotation.y += (tyR - rightArmBone.rotation.y) * LERP
        leftArmBone.rotation.z += (tzL - leftArmBone.rotation.z) * LERP
        rightArmBone.rotation.z += (tzR - rightArmBone.rotation.z) * LERP
      }
    }
    if (hips) {
      const bH = B('Hips')
      const target = bH.x + (lying ? -Math.PI / 2 : 0)
      hips.rotation.x += (target - hips.rotation.x) * 0.2
    }
    // Head/neck orientation per activity: look at screen when working, gesture when collaborating.
    if (neck) {
      const bN = B('Neck')
      const targetX = bN.x + (station.state === 'Working' || station.state === 'Reviewing' ? 0.25 : station.state === 'Collaborating' ? -0.1 : 0)
      const targetY = bN.y + (station.state === 'Collaborating' ? Math.sin(time * 1.5) * 0.25 : 0)
      neck.rotation.x += (targetX - neck.rotation.x) * 0.15
      neck.rotation.y += (targetY - neck.rotation.y) * 0.15
    }
    if (spine2) {
      const bS = B('Spine2')
      const targetZ = bS.z + (station.state === 'Collaborating' ? Math.sin(time * 2) * 0.08 : 0)
      spine2.rotation.z += (targetZ - spine2.rotation.z) * 0.1
    }
    if (body.current) {
      const talk = station.state === 'Collaborating' && !walking ? Math.abs(Math.sin(time * 5)) * 0.03 : 0
      const breathe = station.state === 'Idle' ? Math.sin(time * (lying ? 1.2 : 2)) * 0.015 : 0
      const idleSway = station.state === 'Idle' && !walking ? Math.sin(time * 1.8 + idleSeed * 3) * 0.008 : 0
      const idleTilt = station.state === 'Idle' && !walking ? Math.sin(time * 2.3 + idleSeed * 2) * 0.006 : 0
      const idleTwist = station.state === 'Idle' && !walking ? Math.sin(time * 3.1 + idleSeed * 5) * 0.004 : 0
      const walkBounce = walking ? Math.abs(Math.sin(time * 10)) * 0.025 : 0
      body.current.position.y += ((lying ? (placement.height ?? 0.5) + 0.16 : onFloor ? -0.5 : seated ? -0.14 : 0) + talk + breathe + idleSway + walkBounce - body.current.position.y) * smooth
      body.current.rotation.x += (0 - body.current.rotation.x) * smooth
      body.current.rotation.y += (idleTilt * 0.3 - body.current.rotation.y) * smooth
      body.current.rotation.z += ((idleTwist + (walking ? Math.sin(time * 10) * 0.012 : 0)) - body.current.rotation.z) * smooth
      group.rotation.z += ((station.state === 'Idle' && !walking ? Math.sin(time * 1.5 + idleSeed * 4) * 0.012 : 0) - group.rotation.z) * smooth
    }

  })

  return <group ref={root} position={start}>
    <group ref={body} onClick={(event) => { event.stopPropagation(); onSelect(station, null) }} onPointerOver={() => { document.body.style.cursor = 'pointer' }} onPointerOut={() => { document.body.style.cursor = '' }}>
      <primitive object={scene} castShadow receiveShadow/>
      {unknown && <mesh position={[0, 0.03, 0]} rotation={[-Math.PI / 2, 0, 0]}><ringGeometry args={[0.45, 0.55, 24]}/><meshBasicMaterial color="#e9c47b" transparent opacity={0.85}/></mesh>}
      <object3D ref={anchor} position={[0, 2.05, 0]}/>
    </group>
  </group>
}



/**
 * Screen-space labels: each frame, project every anchor into the canvas and move its DOM label
 * there directly (no React re-render). Labels live outside the Canvas, so they unmount cleanly
 * and use the page's own styles and focus handling.
 */
function LabelProjector({ anchors, labels }: { anchors: Registry<THREE.Object3D>; labels: Registry<HTMLElement> }) {
  const point = useMemo(() => new THREE.Vector3(), [])
  useFrame(({ camera, size }) => {
    const projected: { element: HTMLElement; x: number; y: number; depth: number }[] = []
    for (const [key, object] of anchors.current) {
      const element = labels.current.get(key)
      if (!element) continue
      let shown = true
      for (let node: THREE.Object3D | null = object; node; node = node.parent) if (!node.visible) { shown = false; break }
      object.getWorldPosition(point).project(camera)
      const visible = shown && point.z < 1 && Math.abs(point.x) <= 1.1 && Math.abs(point.y) <= 1.1
      element.style.visibility = visible ? 'visible' : 'hidden'
      if (visible) projected.push({ element, x: ((point.x + 1) / 2) * size.width, y: ((1 - point.y) / 2) * size.height, depth: point.z })
    }
    // Nearest labels keep their spot; a farther label that would overlap one already placed is
    // lifted above it, so every agent stays readable and clickable.
    projected.sort((a, b) => a.depth - b.depth)
    const placed: { left: number; right: number; top: number; bottom: number }[] = []
    for (const label of projected) {
      const width = label.element.offsetWidth
      const height = label.element.offsetHeight
      const x = Math.min(Math.max(label.x, width / 2 + 4), size.width - width / 2 - 4)
      let bottom = label.y
      const left = x - width / 2
      const right = x + width / 2
      for (let guard = 0; guard < 6; guard += 1) {
        const hit = placed.find((box) => left < box.right && right > box.left && bottom - height < box.bottom && bottom > box.top)
        if (!hit) break
        bottom = hit.top - 4
      }
      placed.push({ left, right, top: bottom - height, bottom })
      label.element.style.transform = `translate(${x}px, ${Math.max(bottom, height + 4)}px) translate(-50%, -100%)`
      label.element.style.zIndex = String(Math.round((1 - label.depth) * 10_000))
    }
  })
  return null
}

export interface ViewHandle { reset: () => void }

/** Orbit (drag), pan (right-drag, two fingers, arrow keys or pan mode) and zoom, kept in bounds. */
const Controls = forwardRef<ViewHandle, { panMode: boolean; keyTarget: HTMLElement | null; layout: OfficeLayout; elevation: number }>(function Controls({ panMode, keyTarget, layout, elevation }, handle) {
  const { camera, gl, size } = useThree()
  const controls = useRef<OrbitControls | null>(null)
  const { target: cameraTarget, offset: cameraOffset } = layout.camera
  const target = useMemo(() => new THREE.Vector3(...cameraTarget), [cameraTarget])
  const frame = useMemo(() => () => {
    const aspect = size.width / Math.max(size.height, 1)
    const offset = new THREE.Vector3(...cameraOffset)
    // Narrow (portrait) views need to back off so the whole building fits across.
    offset.setLength(offset.length() * Math.max(1, 1.2 / aspect))
    const focus = target.clone().set(aspect < 1 ? cameraTarget[0] - 1.4 : cameraTarget[0], cameraTarget[1] + elevation, aspect < 1 ? 0.8 : cameraTarget[2])
    const orbit = controls.current
    // An undamped update applies and clears any momentum left from an earlier drag,
    // so it has to happen before the camera is placed, not after.
    if (orbit) { orbit.enableDamping = false; orbit.update() }
    camera.position.copy(focus).add(offset)
    camera.lookAt(focus)
    if (!orbit) return
    orbit.target.copy(focus)
    orbit.update()
    orbit.enableDamping = true
  }, [camera, size.width, size.height, target, cameraOffset, cameraTarget, elevation])

  useEffect(() => {
    const orbit = new OrbitControls(camera, gl.domElement)
    orbit.enableDamping = true
    orbit.screenSpacePanning = false // pan across the floor, not up into the sky
    orbit.minDistance = 5
    orbit.maxDistance = 48
    orbit.minPolarAngle = 0.2
    orbit.maxPolarAngle = 1.32
    orbit.keyPanSpeed = 25
    controls.current = orbit
    frame()
    return () => { orbit.dispose(); controls.current = null }
    // frame() only sets the initial view; re-running it on resize is handled below.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [camera, gl])
  useEffect(() => { frame() }, [frame])
  useEffect(() => {
    const orbit = controls.current
    if (!orbit) return
    orbit.mouseButtons.LEFT = panMode ? THREE.MOUSE.PAN : THREE.MOUSE.ROTATE
    orbit.mouseButtons.RIGHT = panMode ? THREE.MOUSE.ROTATE : THREE.MOUSE.PAN
    orbit.touches.ONE = panMode ? THREE.TOUCH.PAN : THREE.TOUCH.ROTATE
  }, [panMode])
  useEffect(() => {
    const orbit = controls.current
    if (!orbit || !keyTarget) return
    orbit.listenToKeyEvents(keyTarget)
    return () => orbit.stopListenToKeyEvents()
  }, [keyTarget])
  useImperativeHandle(handle, () => ({ reset: frame }), [frame])

  useFrame(() => {
    const orbit = controls.current
    if (!orbit) return
    orbit.update()
    const [x, z] = clampTarget(orbit.target.x, orbit.target.z, layout.pan)
    if (x !== orbit.target.x || z !== orbit.target.z) {
      const shift = new THREE.Vector3(x - orbit.target.x, 0, z - orbit.target.z)
      orbit.target.add(shift)
      camera.position.add(shift)
    }
  })
  return null
})

function register<T>(registry: Registry<T>, key: string) {
  return (value: T | null) => { if (value) registry.current.set(key, value); else registry.current.delete(key) }
}

/** Game House scene on lantai 3 */
function GameHouse() {
  return (
    <group position={[0, FLOOR_3_HEIGHT, 0]}>
      {/* Floor */}
      <mesh position={[0, 0, 0]} rotation={[-Math.PI / 2, 0, 0]} receiveShadow>
        <planeGeometry args={[16, 8]} />
        <meshStandardMaterial color="#1a2335" />
      </mesh>
      {/* Ping-pong table */}
      <mesh position={[12.6, 0.5, -1.4]} castShadow>
        <boxGeometry args={[2.7, 0.8, 1.5]} />
        <meshStandardMaterial color="#2a3a5a" />
      </mesh>
      {/* Arcade machines */}
      {[10.6, 11.6].map((x, i) => (
        <mesh key={i} position={[x, 0.8, -4.75]} castShadow>
          <boxGeometry args={[0.6, 1.6, 0.6]} />
          <meshStandardMaterial color="#3a2a4a" />
        </mesh>
      ))}
      {/* Console sofa */}
      <mesh position={[14.5, 0.3, -4.0]} castShadow>
        <boxGeometry args={[1.5, 0.6, 0.8]} />
        <meshStandardMaterial color="#4a3a2a" />
      </mesh>
      {/* Carrom table */}
      <mesh position={[10.6, 0.5, -0.1]} castShadow>
        <boxGeometry args={[1.2, 0.8, 1.2]} />
        <meshStandardMaterial color="#2a4a3a" />
      </mesh>
    </group>
  )
}

/** TV Overlay capture for office */
function TVOverlayCapture({ cameraRef, sizeRef }: {
  cameraRef: React.RefObject<THREE.Camera | null>
  sizeRef: React.RefObject<{ width: number; height: number } | null>
}) {
  const { camera, size, gl } = useThree()
  useEffect(() => {
    cameraRef.current = camera
    sizeRef.current = { width: size.width, height: size.height }
  }, [camera, size, gl])
  useFrame(() => {
    sizeRef.current = { width: size.width, height: size.height }
  })
  return null
}

/** Current time, refreshed every `interval` ms. */
function useClock(interval: number) {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), interval)
    return () => window.clearInterval(timer)
  }, [interval])
  return now
}

function useThemeName(): 'dark' | 'light' {
  const read = () => (document.documentElement.dataset.theme === 'light' ? 'light' : 'dark')
  const [theme, setTheme] = useState<'dark' | 'light'>(read())
  useEffect(() => {
    const observer = new MutationObserver(() => setTheme(read()))
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] })
    return () => observer.disconnect()
  }, [])
  return theme
}

/** Day in the light theme; evening in the dark theme, when the lamps in the scene switch on. */
function Lighting({ theme }: { theme: 'dark' | 'light' }) {
  const day = theme === 'light'
  return <>
    <color attach="background" args={[day ? '#bfe0ef' : '#1a2335']}/>
    <fog attach="fog" args={[day ? '#bfe0ef' : '#1a2335', 38, 75]}/>
    <hemisphereLight args={[day ? '#fff4e0' : '#7f95bd', day ? '#5d7a4c' : '#1e2620', day ? 1.1 : 0.32]}/>
    <directionalLight position={[10, 16, 9]} intensity={day ? 2.4 : 0.75} color={day ? '#fff1d6' : '#ff9a5a'} castShadow shadow-mapSize={[2048, 2048]} shadow-bias={-0.0004} shadow-camera-left={-16} shadow-camera-right={16} shadow-camera-top={16} shadow-camera-bottom={-16} shadow-camera-far={60}/>
    <directionalLight position={[-8, 7, -6]} intensity={day ? 0.28 : 0.16} color={day ? '#d7e9ff' : '#a9b9e8'}/>
    <ambientLight intensity={day ? 0.35 : 0.14} color={day ? '#ffffff' : '#8fa4d8'}/>
  </>
}

const FLOORS: { floor: Floor; label: string; title: string }[] = [
  { floor: 3, label: 'Game House', title: 'Lantai 3: game house with ping-pong, arcade, and console' },
  { floor: 2, label: 'Kamar & Balkon', title: 'Lantai 2: bedroom, lesehan and balcony' },
  { floor: 1, label: 'Kantor', title: 'Lantai 1: office, lounge, pantry and game room' },
]
const FLOOR_KEY = 'mc.officeFloor'
const SLEEP_KEY = 'mc.officeSleep'

/** An on/off preference kept per browser. */
function useStoredFlag(key: string): [boolean, (value: boolean) => void] {
  const [value, setValue] = useState(() => { try { return localStorage.getItem(key) === '1' } catch { return false } })
  return [value, (next: boolean) => {
    setValue(next)
    try { localStorage.setItem(key, next ? '1' : '0') } catch { /* per-browser convenience only */ }
  }]
}

function useFloor(): [Floor, (floor: Floor) => void] {
  const [floor, setFloor] = useState<Floor>(() => {
    try {
      const val = localStorage.getItem(FLOOR_KEY)
      if (val === '2') return 2
      if (val === '3') return 3
      return 1
    } catch { return 1 }
  })
  return [floor, (next: Floor) => {
    setFloor(next)
    try { localStorage.setItem(FLOOR_KEY, String(next)) } catch { /* per-browser convenience only */ }
  }]
}

export default function Office3D({ stations, onSelect }: { stations: OfficeStation[]; onSelect: (station: OfficeStation, trigger: HTMLElement | null) => void }) {
  const anchors = useRef(new Map<string, THREE.Object3D>())
  const labels = useRef(new Map<string, HTMLElement>())
  const view = useRef<ViewHandle>(null)
  const [panMode, setPanMode] = useState(false)
  const [keyTarget, setKeyTarget] = useState<HTMLElement | null>(null)
  const theme = useThemeName()
  const [floor, setFloor] = useFloor()
  const [sleepMode, setSleepMode] = useStoredFlag(SLEEP_KEY)
  const now = useClock(2000)
  const cameraRef = useRef<THREE.Camera | null>(null)
  const sizeRef = useRef<{ width: number; height: number } | null>(null)
  const tvPosition: [number, number, number] = [4.6, 1.35, -5.03]
  // One unlabeled desk per agent (hot desking); the building is sized for the crew.
  const layout = useMemo(() => createLayout(stations.length), [stations.length])
  // Idle agents wander between the lounge, the game room, the pantry, the street food and
  // lantai 2 (decorative only), spread so no two share a spot. With sleep mode on, every idle
  // agent goes to bed upstairs instead.
  const idleSeats = stations.filter((station) => station.state === 'Idle' && station.room === 'Lounge').map((station) => station.seat)
  const plan = idlePlan(idleSeats, now, layout, sleepMode ? idleSeats : [])
  const wandering = (station: OfficeStation) => station.state === 'Idle' && station.room === 'Lounge' ? plan.get(station.seat) : undefined
  // Agents at the meeting table take the next free place around it.
  const meetingOrder = stations.filter((station) => station.roomPosition === 'meeting-area').map((station) => station.id)
  const placement = (station: OfficeStation) => wandering(station)?.placement ?? placementFor(station, layout, Math.max(0, meetingOrder.indexOf(station.id)))
  const floorCount = (value: Floor) => stations.filter((station) => floorOf(placement(station).position) === value).length
  const occupiedSeats = new Set(stations.filter((station) => station.room === 'Workspace' && station.roomPosition !== 'meeting-area' && station.state !== 'Offline').map((station) => station.seat))
  return <div className="office-3d" ref={setKeyTarget} tabIndex={0} role="region" aria-label="3D office. Drag to rotate, right-drag or two fingers to pan, scroll to zoom, arrow keys pan when focused. Page Up and Page Down change floors." onKeyDown={(event) => {
    if (event.key === 'PageUp' || event.key === 'PageDown') {
      event.preventDefault()
      const nextFloor = floor === 1 ? 2 : (floor === 2 ? 3 : 1)
      setFloor(nextFloor)
    }
  }}>
    <Canvas shadows dpr={[1, 2]} camera={{ position: [-3, 13, 16], fov: 40, near: 0.5, far: 150 }} gl={{ antialias: true }}>
      <Lighting theme={theme}/>
      <Environment night={theme === 'dark'} layout={layout} floor={floor}/>
      {floor === 1 && layout.desks.map((position, index) => {
        const owner = stations.find((station) => station.seat === index + 1)
        return <WorkDesk key={index} position={position} active={occupiedSeats.has(index + 1)} kind={owner ? screenKindFor(owner.id, owner.role) : 'general'} withChair/>
      })}
      {stations.map((station) => <Character key={station.id} station={station} placement={placement(station)} layout={layout} floor={floor} onSelect={onSelect} anchor={register(anchors, `agent-${station.id}`)}/>)}
      <LabelProjector anchors={anchors} labels={labels}/>
      <TVOverlayCapture cameraRef={cameraRef} sizeRef={sizeRef}/>
      <Controls key={layout.deskCount} ref={view} panMode={panMode} keyTarget={keyTarget} layout={layout} elevation={floor === 2 ? FLOOR_HEIGHT : floor === 3 ? FLOOR_3_HEIGHT : 0}/>
      {floor === 3 && <GameHouse/>}
    </Canvas>
    <TvOverlay3D tvPosition={tvPosition} floor={floor} cameraRef={cameraRef} sizeRef={sizeRef}/>
    <div className="office-3d-labels">
      {stations.map((station) => {
        const badge = officeStateBadge(station.state)
        const busy = ['Working', 'Reviewing', 'Collaborating'].includes(station.state)
        const idle = wandering(station)
        return <button key={station.id} ref={register(labels, `agent-${station.id}`)} type="button" className={`agent-tag-3d state-${station.state.toLowerCase()}`} onClick={(event) => onSelect(station, event.currentTarget)} aria-label={`${station.name}. ${station.state}.${station.activity ? ` ${station.activity}.` : ''}${idle ? ` ${idle.placement.label ?? idle.stop.label}.` : ''} Open station details.`}>
          {busy && station.activity && <span className="speech speech-3d">{station.activity}</span>}
          {idle && <span className={`speech speech-3d speech-idle${idle.placement.pose === 'lie' ? ' speech-sleep' : ''}`}>{idle.placement.pose === 'lie' ? '💤 ' : ''}{idle.placement.label ?? idle.stop.label}</span>}
          <span className="agent-tag-row"><span className="pixel-station-name">{station.privacy === 'locked' ? '🔒 ' : ''}{station.name}</span><span className={`badge ${badge.tone}`}>{station.state === 'Idle' ? 'Idle' : station.state}</span></span>
        </button>
      })}
    </div>
    <div className="office-3d-floors" role="group" aria-label="Floors">
      {FLOORS.map((item) => {
        const pageDir = item.floor === 3 ? 'Up' : (item.floor === 2 ? 'Down' : 'Up')
        return <button key={item.floor} type="button" className={floor === item.floor ? 'active' : ''} aria-pressed={floor === item.floor} onClick={() => setFloor(item.floor)} title={`${item.title} (Page ${pageDir})`}>
          <b>{item.floor}</b><span>{item.label}</span><small>{floorCount(item.floor)}</small>
        </button>
      })}
    </div>
    <div className="office-3d-tools">
      <button type="button" className={sleepMode ? 'active sleep' : ''} aria-pressed={sleepMode} onClick={() => { setSleepMode(!sleepMode); if (!sleepMode && idleSeats.length > 0) setFloor(2) }} title="Send every idle agent to bed on lantai 2">💤 Tidur</button>
      <button type="button" className={panMode ? 'active' : ''} aria-pressed={panMode} onClick={() => setPanMode((value) => !value)} title="Drag moves the view instead of rotating it">✥ Geser</button>
      <button type="button" onClick={() => view.current?.reset()} title="Back to the starting view">↺ Reset view</button>
    </div>
  </div>
}