<script setup>
import { ref, shallowRef, reactive, computed, watch, nextTick, onMounted, onUpdated, onBeforeUnmount } from 'vue'
import {
  layoutGraph, subLayout, levelCounts, levelAtZoom, zoomForLevel, rankItems, placeOnScreen, slots, labelSize, restSize, boxAt,
  edgePath, ghostPath, kicker, labelVenue, TITLE_LINE, TAG_GAP,
} from './graph.mjs'
import { restPoints, fanPoints } from './orbits.mjs'
import { markFor } from './types.mjs'
import { frameCamera, glideMs, onTheWay, smooth, stepApart, wheelIntent } from './camera.mjs'

/* The graph fills the space it is given — never more than the window — and
   you move around it like a map: two fingers or a drag to move, pinch or a
   mouse wheel to zoom. It holds still otherwise: a label keeps its side of
   its dot, and pinning makes one small glide that clearing undoes.
   Type stays one size at every zoom; labels that would collide are left out
   until zooming in makes room for them. Zoom is also the detail control:
   zoomed out shows the main works, the fitted view adds the talks and
   posters that presented them, zoomed in shows everything. Everything is
   laid out once, so zooming reveals and hides and never reshuffles.
   See DESIGN.md, "Zoom". */

const props = defineProps({
  /* What to lay out: the whole (filtered) collection of works. How much of
     it is on show follows the zoom. */
  items: { type: Array, required: true },
  selectedId: { type: String, default: null },
  /* Similarity edges from <collection>.similarity.json; null → shared tags. */
  pairs: { type: Array, default: null },
  /* parent id → the talks and posters that orbit it (orbits.mjs). They are
     drawn round the parent's dot, never laid out on their own. */
  satellites: { type: Map, default: () => new Map() },
  /* An item being previewed from search: shown like a hover. */
  peekId: { type: String, default: null },
})

const emit = defineEmits(['select', 'hover', 'links'])

const stage = ref(null)
const size = reactive({ w: 0, h: 0 })
const hoveredId = ref(null)
/* The node that has keyboard focus, if any: kept on show like a hover. */
const focusedId = ref(null)
const generation = ref(0)
/* The whole collection, laid out once; `layout` is the part on show. */
const full = ref({ nodes: [], edges: [], adjacency: new Map(), width: 1200, height: 700, centre: { x: 600, y: 350 } })

/* ── layout ───────────────────────────────────────────────────────────── */

/* The layout is shaped to the stage, but only re-run when that shape changes
   by a visible amount — not on every pixel of a window drag. */
const aspect = computed(() => {
  if (!size.w || !size.h) return null
  return Math.min(2.5, Math.max(1, Math.round((size.w / size.h) * 4) / 4))
})

/* The pin the last layout already framed, so its own watcher doesn't fly in. */
let framedWithLayout = null

watch(() => [props.items, props.pairs, aspect.value], ([items, pairs, a]) => {
  if (!a) return
  full.value = layoutGraph(items, pairs, { aspect: a })
  generation.value += 1
  setHover(null)
  before = null
  setNudge(new Map(), false)
  fitView(false)
  /* A pin that arrives with the drawing (a link, a search) opens framed,
     without a fly-in. */
  if (props.selectedId) { frameItem(props.selectedId, { animate: false }); framedWithLayout = props.selectedId; before = wholeView() }
  nextTick(measureControls)
}, { immediate: true })

/* Most important first: the order zooming in reveals things, and labels them. */
const fullRank = computed(() => rankItems(props.items, props.pairs))
const counts = computed(() => levelCounts(props.items.length))

/* ── camera ───────────────────────────────────────────────────────────── */

/* screen = world × k + (x, y) */
const cam = reactive({ k: 1, x: 0, y: 0 })
const MARGIN = 28
const CONTROLS = 20   // room kept clear along the bottom edge for the control strip
let fitK = 1
/* fitK as the page sees it, so the detail step can follow the zoom. */
const fitScale = ref(1)

const minK = () => fitK * 0.6
const maxK = () => Math.max(1.6, fitK * 3)

function fitted() {
  const { width: W, height: H } = full.value
  const k = Math.min((size.w - MARGIN * 2) / W, (size.h - MARGIN * 2 - CONTROLS) / H, 1.25)
  return { k, x: (size.w - W * k) / 2, y: (size.h - CONTROLS - H * k) / 2 }
}

/* Never lose the drawing: some of it always stays in view. */
function clampPan(c) {
  const { width: W, height: H } = full.value
  const keepX = Math.min(size.w * 0.3, W * c.k), keepY = Math.min(size.h * 0.3, H * c.k)
  c.x = Math.min(size.w - keepX, Math.max(keepX - W * c.k, c.x))
  c.y = Math.min(size.h - keepY, Math.max(keepY - H * c.k, c.y))
  return c
}

const reduceMotion = typeof window !== 'undefined' &&
  window.matchMedia?.('(prefers-reduced-motion: reduce)').matches

/* The view the labels are arranged for: where a glide is going, or where the
   camera last came to rest. While the camera moves, labels ride along with
   their dots and are only arranged afresh for the next view, so nothing hops
   about on the way. `slots` is an arrangement to go back to (null: the
   opening one); left out, the arrangement on screen is kept where it fits. */
const view = shallowRef({ k: 1, x: 0, y: 0 })

let tween = 0
let gliding = false
function stopGlide() {
  cancelAnimationFrame(tween)
  gliding = false
}
function moveTo(target, { animate = true, ms = 260, slots } = {}) {
  stopGlide()
  clearTimeout(restTimer)
  const to = { k: target.k, x: target.x, y: target.y }
  view.value = slots === undefined ? { ...to } : { ...to, slots }
  if (!animate || reduceMotion) { Object.assign(cam, to); return }
  const from = { ...cam }
  const t0 = performance.now()
  gliding = true
  const step = now => {
    const u = Math.min(1, Math.max(0, (now - t0) / ms))
    Object.assign(cam, onTheWay(from, to, u))
    if (u < 1) tween = requestAnimationFrame(step)
    else gliding = false
  }
  tween = requestAnimationFrame(step)
}
/* A run of presses adds up from where the last one was going. */
const heading = () => (gliding ? { k: view.value.k, x: view.value.x, y: view.value.y } : { ...cam })

/* Once a hand on the map has stopped, labels settle for the new view. */
let restTimer = 0
function restSoon() {
  clearTimeout(restTimer)
  restTimer = setTimeout(() => { view.value = { ...cam } }, 140)
}
/* Moving the map by hand takes it over: clearing the pin then leaves it be. */
let before = null
const wholeView = () => ({ ...fitted(), slots: null })
function byHand() {
  stopGlide()
  before = null
  restSoon()
}

function fitView(animate = true) {
  if (!size.w) return
  const f = fitted()
  fitK = f.k
  fitScale.value = f.k
  before = null
  moveTo(f, { animate, slots: props.selectedId ? undefined : null })
}

function zoomed(from, px, py, factor) {
  const k = Math.min(maxK(), Math.max(minK(), from.k * factor))
  const r = k / from.k
  return clampPan({ k, x: px - (px - from.x) * r, y: py - (py - from.y) * r })
}
/* The buttons, the keys and a double-click: one short glide. */
function glideZoom(px, py, factor) {
  before = null
  moveTo(zoomed(heading(), px, py, factor))
}
const zoomBy = factor => glideZoom(size.w / 2, (size.h - CONTROLS) / 2, factor)

/* ── stepping apart ───────────────────────────────────────────────────── */

/* Small shifts from the settled places round a pin, in screen px
   (camera.mjs, stepApart): id → { dx, dy }. `nudge` is where the dots are
   now, `nudgeTo` where they are going. */
const nudge = shallowRef(new Map())
const nudgeTo = shallowRef(new Map())
let nudgeTween = 0
function setNudge(to, animate = true) {
  cancelAnimationFrame(nudgeTween)
  if (!to.size && !nudge.value.size) { if (nudgeTo.value.size) nudgeTo.value = to; return }
  nudgeTo.value = to
  if (!animate || reduceMotion) { nudge.value = to; return }
  const from = nudge.value
  const ids = [...new Set([...from.keys(), ...to.keys()])]
  const none = { dx: 0, dy: 0 }
  const t0 = performance.now()
  const step = now => {
    const u = Math.min(1, Math.max(0, (now - t0) / 420))
    if (u >= 1) { nudge.value = to; return }
    const e = smooth(u)
    nudge.value = new Map(ids.map(id => {
      const a = from.get(id) || none, b = to.get(id) || none
      return [id, { dx: a.dx + (b.dx - a.dx) * e, dy: a.dy + (b.dy - a.dy) * e }]
    }))
    nudgeTween = requestAnimationFrame(step)
  }
  nudgeTween = requestAnimationFrame(step)
}

/* ── what is on show ──────────────────────────────────────────────────── */

/* A satellite stands for its parent in focus and framing. Defined before
   visibleIds, which reads it as soon as the graph mounts with a pin. */
const parentOf = computed(() => {
  const m = new Map()
  for (const [parent, list] of props.satellites) for (const i of list) m.set(i.id, parent)
  return m
})
const famId = id => parentOf.value.get(id) || id
/* The same, before visibility: a pinned talk keeps its paper on show. */
const parentOfAll = parentOf

const level = computed(() => levelAtZoom(cam.k / fitScale.value, counts.value.length))
/* The top of the ranking for this zoom, plus whatever is pinned, previewed,
   hovered or focused, and everything the pin links to: those stay on show
   however far you zoom out. Zooming out from under the pointer or the
   keyboard focus would otherwise remove the node with no mouseleave or
   blur, leaving the graph dimmed round nothing and focus on <body>. */
const visibleIds = computed(previous => {
  const ids = new Set(fullRank.value.slice(0, counts.value[level.value]))
  for (const id of [props.selectedId, props.peekId, hoveredId.value, focusedId.value]) {
    if (!id) continue
    const f = parentOfAll.value.get(id) || id
    if (!full.value.adjacency.has(f)) continue
    ids.add(f)
    if (id === props.selectedId) for (const n of full.value.adjacency.get(f)) ids.add(n)
  }
  /* Hovering what is already on show changes nothing: hand back the same
     set, so the layout isn't rebuilt on every mouseenter. */
  if (previous && previous.size === ids.size && [...ids].every(id => previous.has(id))) return previous
  return ids
})
const layout = computed(() =>
  subLayout(full.value, props.items.filter(i => visibleIds.value.has(i.id)), props.pairs))
const rank = computed(() => fullRank.value.filter(id => visibleIds.value.has(id)))
/* The lines actually drawn, and why: the page says "linked by …" only for
   these, not for every candidate pair in the similarity file. */
watch(() => layout.value.edges, edges => {
  emit('links', edges.map(e => ({ source: e.source.id, target: e.target.id, reasons: e.reasons || [] })))
}, { immediate: true })

/* The step dots between − and +: each zooms to the view that shows it. */
function showLevel(lv) {
  if (lv === level.value) return
  if (counts.value.length === 3 && lv === 1) { fitView(); return }
  const target = zoomForLevel(lv, counts.value.length) * fitScale.value
  zoomBy(target / heading().k)
}
const LEVEL_WORDS = ['the main pieces of work', 'with the talks and posters that presented them', 'everything']
const levelTitle = i => (i === counts.value.length - 1
  ? `Zoom in to show all ${counts.value[i]}`
  : `${i < level.value ? 'Zoom out' : 'Zoom'} to show ${counts.value[i]}, ${LEVEL_WORDS[i]}`)

/* Pinning leans in: a small zoom about the item, a slide only as far as its
   links need, and a little room made round them. The rest keep their places.
   A satellite frames its paper's neighbourhood. */
function frameItem(id, { animate = true } = {}) {
  if (!size.w || !id) return
  const f = famId(id)
  const byId = new Map(layout.value.nodes.map(n => [n.id, n]))
  const n = byId.get(f)
  if (!n) return
  const links = [...(layout.value.adjacency.get(f) || [])].map(x => byId.get(x)).filter(Boolean)
  const members = [n, ...links]
  const box = {
    x0: Math.min(...members.map(m => m.x)), y0: Math.min(...members.map(m => m.y)),
    x1: Math.max(...members.map(m => m.x)), y1: Math.max(...members.map(m => m.y)),
  }
  const from = heading()
  const to = frameCamera({ at: n, box, cam: from, size: { w: size.w, h: size.h }, fitK, maxK: maxK(), controls: CONTROLS }) || from
  const lifted = new Set(members.map(m => m.id))
  const marks = layout.value.nodes.map(m => {
    const x = m.x * to.k + to.x, y = m.y * to.k + to.y
    const dot = { x0: x - m.r, y0: y - m.r, x1: x + m.r, y1: y + m.r }
    if (!lifted.has(m.id)) return { id: m.id, box: dot }
    /* Its name counts too, on the side where it now stands. */
    const s = sizes.value.get(m.id).short
    const opts = slots({ x, y, r: m.r }, s)
    const o = opts.find(q => q.slot === lastSlots?.get(m.id)?.slot) ?? opts.find(q => q.slot === m.slot) ?? opts[0]
    const b = boxAt(o.lx, o.ly, o.anchor, s)
    return {
      id: m.id, lifted: true, fixed: m.id === f,
      box: { x0: Math.min(b.x0, dot.x0), y0: Math.min(b.y0, dot.y0), x1: Math.max(b.x1, dot.x1), y1: Math.max(b.y1, dot.y1) },
    }
  })
  setNudge(stepApart(marks), animate)
  moveTo(to, { animate, ms: glideMs(from, to, n) })
}
/* Clearing the pin undoes the glide, unless the map has been moved since. */
watch(() => props.selectedId, (id, was) => {
  const already = framedWithLayout === id
  framedWithLayout = null
  if (id) {
    if (already) return
    if (!was) before = { ...heading(), slots: restSlots }
    frameItem(id)
    return
  }
  setNudge(new Map())
  if (before) {
    const back = before
    before = null
    moveTo(back, { ms: glideMs(heading(), back, { x: full.value.width / 2, y: full.value.height / 2 }), slots: back.slots })
  }
})

const canZoomIn = computed(() => cam.k < maxK() - 1e-3)
const canZoomOut = computed(() => cam.k > minK() + 1e-3)

/* Two fingers on a trackpad move the graph; a pinch or a mouse wheel zooms
   about the pointer. A pinch follows the fingers; a wheel's notches are eased
   into one movement. */
let gesture = null
let wheelTo = null   // { k, px, py } a mouse wheel is easing toward
let wheelFrame = 0
function onWheel(e) {
  e.preventDefault()
  if (e.target.closest?.('.controls')) return
  const now = performance.now()
  const kind = wheelIntent(e, gesture, now)
  gesture = { kind, at: now }
  holdHover(e)
  if (kind === 'pan') {
    stopWheel()
    byHand()
    if (hoveredId.value) setHover(null)
    Object.assign(cam, clampPan({ k: cam.k, x: cam.x - e.deltaX, y: cam.y - e.deltaY }))
    return
  }
  const rect = stage.value.getBoundingClientRect()
  const px = e.clientX - rect.left, py = e.clientY - rect.top
  const delta = e.deltaMode === 1 ? e.deltaY * 33 : e.deltaY
  const factor = Math.min(1.25, Math.max(0.8, Math.exp(-delta * (e.ctrlKey ? 0.01 : 0.0015))))
  byHand()
  if (e.ctrlKey || reduceMotion) {
    stopWheel()
    Object.assign(cam, zoomed(cam, px, py, factor))
    return
  }
  wheelTo = { k: Math.min(maxK(), Math.max(minK(), (wheelTo?.k ?? cam.k) * factor)), px, py }
  if (!wheelFrame) wheelFrame = requestAnimationFrame(t => easeWheel(t, t))
}
function stopWheel() {
  cancelAnimationFrame(wheelFrame)
  wheelFrame = 0
  wheelTo = null
}
function easeWheel(now, last) {
  if (!wheelTo) { wheelFrame = 0; return }
  const { k, px, py } = wheelTo
  const near = Math.abs(k / cam.k - 1) < 0.002
  const share = near ? 1 : 1 - Math.exp(-Math.max(8, now - last) / 80)
  Object.assign(cam, zoomed(cam, px, py, (k / cam.k) ** share))
  restSoon()
  if (near) { stopWheel(); return }
  wheelFrame = requestAnimationFrame(t => easeWheel(t, now))
}

/* When the graph moves under a pointer that is holding still, whatever slides
   beneath it hasn't been pointed at: hovering waits for the pointer to move. */
let still = null
function holdHover(e) { still = { x: e.clientX, y: e.clientY } }
const isStill = e => Boolean(still) && Math.hypot(e.clientX - still.x, e.clientY - still.y) < 3
function onEnter(id, e) { if (!isStill(e)) setHover(id) }

/* Drag anywhere to pan. A press only becomes a drag once it has moved, so a
   click on a node is still a click; the click that ends a drag is swallowed. */
let press = null
let swallowClick = false
const dragging = ref(false)
function onPointerDown(e) {
  if (e.button !== 0 || e.target.closest('.controls')) return
  stopWheel()
  stopGlide()
  if (view.value.k !== cam.k || view.value.x !== cam.x || view.value.y !== cam.y) restSoon()
  press = { id: e.pointerId, sx: e.clientX, sy: e.clientY, x: cam.x, y: cam.y, dragging: false }
}
function onPointerMove(e) {
  if (still && !isStill(e)) {
    still = null
    const under = e.target.closest?.('[data-id]')
    if (under && !press) setHover(under.dataset.id)
  }
  if (!press || e.pointerId !== press.id) return
  const dx = e.clientX - press.sx, dy = e.clientY - press.sy
  if (!press.dragging && Math.hypot(dx, dy) < 4) return
  if (!press.dragging) {
    press.dragging = true
    dragging.value = true
    stage.value.setPointerCapture(e.pointerId)
  }
  byHand()
  Object.assign(cam, clampPan({ k: cam.k, x: press.x + dx, y: press.y + dy }))
}
function onPointerUp() {
  if (press?.dragging) {
    swallowClick = true
    setTimeout(() => { swallowClick = false }, 0)
  }
  press = null
  dragging.value = false
}

function onDblClick(e) {
  if (!e.target.classList.contains('backdrop')) return
  const rect = stage.value.getBoundingClientRect()
  glideZoom(e.clientX - rect.left, e.clientY - rect.top, e.shiftKey ? 1 / 1.8 : 1.8)
}

function onKey(e) {
  if (e.metaKey || e.ctrlKey || e.altKey) return
  const pan = { ArrowLeft: [60, 0], ArrowRight: [-60, 0], ArrowUp: [0, 60], ArrowDown: [0, -60] }[e.key]
  if (e.key === '+' || e.key === '=') zoomBy(1.4)
  else if (e.key === '-' || e.key === '_') zoomBy(1 / 1.4)
  else if (e.key === '0') fitView()
  else if (pan && e.target === stage.value) {
    const from = heading()
    before = null
    moveTo(clampPan({ k: from.k, x: from.x + pan[0], y: from.y + pan[1] }))
  }
  else return
  e.preventDefault()
}

/* ── projection ───────────────────────────────────────────────────────── */

const toScreen = n => ({ x: n.x * cam.k + cam.x, y: n.y * cam.k + cam.y })

/* The dots seen from a camera, with their shifts round a pin. */
const project = (nodes, c, shifts) => new Map(nodes.map(n => {
  const o = shifts.get(n.id)
  return [n.id, { id: n.id, x: n.x * c.k + c.x + (o?.dx || 0), y: n.y * c.k + c.y + (o?.dy || 0), r: n.r }]
}))
const points = computed(() => project(layout.value.nodes, cam, nudge.value))

/* The families whose copies are fanned out and labelled: the pinned one,
   and the one hovered or previewed, so pointing at something else never
   takes the pinned paper's labels away. A family folds back a moment after
   it stops being wanted, so the pointer can travel from the paper's dot to
   a copy without the copy running away. */
const wantedFamilies = computed(() => {
  const out = []
  for (const id of [hoveredId.value || peek.value, props.selectedId]) {
    const f = id ? famId(id) : null
    if (f && !out.includes(f) && props.satellites.get(f)?.length && points.value.has(f)) out.push(f)
  }
  return out.join(' ')   // a string, so an unchanged set triggers nothing
})
const satFamilies = ref(new Set())
let foldTimer = 0

/* A showing is a paler copy of its paper's dot (orbits.mjs): half behind it
   at rest, fanned out beside it when its family is focused. Copies keep a
   constant screen size and distance, so they are placed after projection.
   dx/dy are offsets from the paper's dot; x/y where the copy is now. */
function copiesAt(P, fanned) {
  const out = new Map()   // parent id → [{ id, item, x, y, dx, dy, r, colour, year, venue, kicker }]
  const nodeById = new Map(layout.value.nodes.map(n => [n.id, n]))
  for (const [parent, list] of props.satellites) {
    const p = P.get(parent)
    if (!p) continue
    const out0 = fanned.has(parent)
    const at = out0 ? fanPoints(p, list.length, nodeById.get(parent)?.slot === 1) : restPoints(p, list.map(i => i.id))
    out.set(parent, at.map((o, i) => ({
      id: list[i].id,
      item: list[i],
      x: o.x,
      y: o.y,
      dx: o.x - p.x,
      dy: o.y - p.y,
      r: p.r,
      colour: nodeById.get(parent)?.colour || markFor(list[i]).colour,
      year: list[i].year,
      venue: labelVenue(list[i]),
      kicker: kicker(list[i]),
    })))
  }
  return out
}
const satPoints = computed(() => copiesAt(points.value, satFamilies.value))
const satsOf = id => satPoints.value.get(id) || []

/* Edges are redrawn in screen space, so a stroke keeps its weight at every
   zoom and only its course scales. */
const screenEdges = computed(() => {
  const P = points.value
  const nodes = layout.value.nodes
  if (!nodes.length) return []
  const c = toScreen({
    x: nodes.reduce((a, n) => a + n.x, 0) / nodes.length,
    y: nodes.reduce((a, n) => a + n.y, 0) / nodes.length,
  })
  return layout.value.edges.map((e, i) => {
    const edge = { source: P.get(e.source.id), target: P.get(e.target.id), weight: e.weight }
    return {
      key: `${e.source.id}|${e.target.id}`,
      source: e.source.id,
      target: e.target.id,
      explicit: e.explicit,
      weak: e.weak,
      i,
      d: edgePath(edge, i, c),
      ghost: ghostPath(edge, c),
    }
  })
})

/* ── labels ───────────────────────────────────────────────────────────── */

/* Real widths from the real fonts, once they have loaded; until then the
   layout's estimates. */
const fontsReady = ref(0)
let ctx = null
function pen() {
  if (typeof document === 'undefined') return null
  ctx ||= document.createElement('canvas').getContext('2d')
  if (!ctx) return null
  const root = getComputedStyle(document.documentElement)
  const serif = root.getPropertyValue('--page-serif') || 'Georgia, serif'
  const sans = root.getPropertyValue('--page-sans') || 'sans-serif'
  const width = (font, text) => { ctx.font = font; return ctx.measureText(text).width }
  return {
    title: t => width(`13px ${serif}`, t),
    year: t => width(`600 11px ${sans}`, t) + t.length * 0.22,
    venue: t => width(`400 11px ${sans}`, t) + t.length * 0.22,
  }
}
/* A work's label: the year, then the title on the same line. */
function measured(n, lines) {
  const est = restSize(n, lines)
  const w = pen()
  if (!w) return est
  const tag = n.tag ? (n.year ? w.year(n.tag) : w.venue(n.tag)) + TAG_GAP : 0
  return { w: Math.ceil(Math.max(0, ...lines.map((l, i) => w.title(l) + (i ? 0 : tag)))) + 2, h: est.h }
}
/* A talk or poster beside its paper: year and venue, no title. */
function measuredKicker(x) {
  const est = labelSize({ kicker: x.kicker }, [])
  const w = pen()
  return w ? { w: Math.ceil(w.year(String(x.year || '')) + w.venue(`${x.year ? ' · ' : ''}${x.venue || ''}`)) + 2, h: est.h } : est
}
const sizes = computed(() => {
  void fontsReady.value
  return new Map(layout.value.nodes.map(n => [n.id, {
    full: measured(n, n.lines), short: measured(n, n.short),
  }]))
})

/* The pinned item's family: always fanned out and labelled. */
const pinFam = computed(() => {
  const f = props.selectedId ? famId(props.selectedId) : null
  return f && layout.value.adjacency.has(f) ? f : null
})

const controlsBox = ref(null)
const satBox = x => ({ x0: x.x - x.r - 2, y0: x.y - x.r - 2, x1: x.x + x.r + 2, y1: x.y + x.r + 2 })
const asPoint = x => {
  const z = measuredKicker(x)
  return { id: x.id, x: x.x, y: x.y, r: x.r, sizes: { full: z, short: z }, slot: 0 }
}
/* Zoomed in this far past the fit, titles are given whole where there's room. */
const READ_ZOOM = 2
const bounds = () => ({ x0: 6, y0: 6, x1: size.w - 6, y1: size.h - 6 })

/* The arrangements last on screen: any, and with nothing pinned. */
let lastSlots = null
let restSlots = null

/* Where each label stands for `view`: which side of its dot, and how much of
   its title. Who goes first: the pinned item, then its talks and posters,
   then what it links to, strongest link first; then labels already on show,
   then the rest by how much they anchor the collection. Hovering is not part
   of this: pointing at something never rearranges the others. */
const arranged = computed(previous => {
  void fontsReady.value
  const v = view.value
  const prior = 'slots' in v ? v.slots : previous?.at
  const S = sizes.value
  const f = pinFam.value
  const at = project(layout.value.nodes, v, nudgeTo.value)
  const copies = copiesAt(at, new Set(f ? [f] : []))
  const family = (f && copies.get(f)) || []
  const pts = [...layout.value.nodes.map(n => ({ ...at.get(n.id), sizes: S.get(n.id), slot: n.slot })), ...family.map(asPoint)]
  const others = [...copies].filter(([parent]) => parent !== f).flatMap(([, list]) => list)
  const first = f ? [f, ...family.map(x => x.id), ...layout.value.edges
    .filter(e => e.source.id === f || e.target.id === f)
    .sort((a, b) => (b.score ?? b.weight) - (a.score ?? a.weight))
    .map(e => (e.source.id === f ? e.target.id : e.source.id))] : []
  const seen = new Set(first)
  const rest = rank.value.filter(id => !seen.has(id))
  const order = [...first, ...rest.filter(id => prior?.has(id)), ...rest.filter(id => !prior?.has(id))]
  /* Going back to an arrangement brings back that very one. Round a pin,
     labels it doesn't concern stay exactly as they were or step out. */
  const out = v.slots && !f ? v.slots : placeOnScreen(pts, order, bounds(), {
    hold: f && previous && !('slots' in v) ? new Set(rest) : null,
    avoid: [...others.map(satBox), ...(controlsBox.value ? [controlsBox.value] : [])],
    always: f ? [f] : [], free: first, grow: v.k >= fitScale.value * READ_ZOOM, protect: family.map(x => x.id), prior,
  })
  lastSlots = out
  if (!props.selectedId) restSlots = out
  return { at: out, from: new Map(pts.map(p => [p.id, p])), order, settled: v }
})

const shifted = (b, dx, dy) => ({ x0: b.x0 + dx, y0: b.y0 + dy, x1: b.x1 + dx, y1: b.y1 + dy })
const crosses = (a, b) => a.x0 < b.x1 && b.x0 < a.x1 && a.y0 < b.y1 && b.y0 < a.y1

/* The labels as they are now: each rides with its dot. On the way to
   somewhere else, one that would run into a more important label waits. */
const placed = computed(() => {
  const { at, from, order, settled } = arranged.value
  const moving = Math.abs(settled.k / cam.k - 1) > 1e-3
  const sats = new Map(satsOf(pinFam.value).map(x => [x.id, x]))
  const out = new Map()
  const boxes = []
  for (const id of order) {
    const l = at.get(id)
    const p = points.value.get(id) || sats.get(id)
    if (!l || !p) continue
    const a = from.get(id)
    const dx = p.x - a.x, dy = p.y - a.y
    const box = shifted(l.box, dx, dy)
    if (moving && boxes.some(b => crosses(b, box))) continue
    boxes.push(box)
    out.set(id, {
      ...l, lx: l.lx + dx, ly: l.ly + dy, box,
      leader: l.leader && { x1: l.leader.x1 + dx, y1: l.leader.y1 + dy, x2: l.leader.x2 + dx, y2: l.leader.y2 + dy },
    })
  }
  return out
})

/* A paper pointed at, not pinned: its talks and posters fan out, named where
   there is room among what is already there. */
const hoverSats = computed(() => {
  const sats = [...satFamilies.value].filter(f => f !== pinFam.value).flatMap(satsOf)
  if (!sats.length) return new Map()
  const avoid = [
    ...[...placed.value.values()].map(l => l.box),
    ...[...points.value.values()].map(satBox),
    ...(controlsBox.value ? [controlsBox.value] : []),
  ]
  const full = hoverLabel.value
  if (full) avoid.push(full.box)
  return placeOnScreen(sats.map(asPoint), sats.map(x => x.id), bounds(), { avoid, free: sats.map(x => x.id) })
})

/* A hovered item whose name is left out shows it, on top. */
function forcedLabel(id, slot) {
  const p = points.value.get(id)
  const s = sizes.value.get(id)?.short
  if (!p || !s) return null
  const options = slots({ ...p }, s).slice(0, 2)
    .map(o => ({ lx: o.lx, ly: o.ly, anchor: o.anchor, slot: o.slot, box: boxAt(o.lx, o.ly, o.anchor, s) }))
  const inside = options.filter(o => o.box.x0 >= 0 && o.box.x1 <= size.w)
  return (inside.length ? inside : options).sort((a, b) => (b.slot === slot) - (a.slot === slot))[0]
}

const hoverLabel = computed(() => {
  const h = hoveredId.value || (peek.value && famId(peek.value))
  if (!h || placed.value.has(h)) return null
  const n = layout.value.nodes.find(x => x.id === h)
  const at = n && forcedLabel(h, n.slot)
  return at ? { node: n, ...at, forced: true } : null
})
const labels = computed(() => {
  const out = []
  const nodeById = new Map(layout.value.nodes.map(n => [n.id, n]))
  for (const [id, at] of placed.value) {
    if (parentOf.value.has(id) && !nodeById.has(id)) continue
    if (id === hoverLabel.value?.node.id) continue
    out.push({ node: nodeById.get(id), ...at, forced: false })
  }
  if (hoverLabel.value) out.push(hoverLabel.value)
  return out
})
/* Names that answer the pointer: all but those a pin has faded away. */
const labelFor = computed(() => new Map(labels.value
  .filter(l => !pinFam.value || isNear(l.node.id)).map(l => [l.node.id, l])))
/* The fanned families' satellites, each labelled with its kicker only: the
   title is already on the paper's label. */
const satLabels = computed(() => [...satFamilies.value].flatMap(satsOf)
  .map(x => ({ sat: x, at: placed.value.get(x.id) || hoverSats.value.get(x.id) }))
  .filter(x => x.at).map(x => ({ sat: x.sat, ...x.at })))

/* ── focus ────────────────────────────────────────────────────────────── */

function setHover(id) {
  hoveredId.value = id
  emit('hover', id)
}

/* A search preview counts only if the item is drawn; a hidden one would
   dim everything and light nothing. */
const peek = computed(() => {
  const id = props.peekId
  return id && layout.value.adjacency.has(famId(id)) ? id : null
})
/* A pin holds the focus; pointing elsewhere adds to it and takes nothing
   away. With nothing pinned, what you point at is the focus. */
const pointedFam = computed(() => {
  const id = hoveredId.value || peek.value
  return id ? famId(id) : null
})
const focusFam = computed(() => pinFam.value || pointedFam.value)
/* Registered here, once peek exists: it reads it straight away. */
watch(wantedFamilies, key => {
  clearTimeout(foldTimer)
  const want = key ? key.split(' ') : []
  const now = satFamilies.value
  /* Fan out at once; fold back after a moment. */
  if (want.some(f => !now.has(f))) satFamilies.value = new Set([...now, ...want])
  if ([...satFamilies.value].some(f => !want.includes(f))) {
    foldTimer = setTimeout(() => {
      const still = wantedFamilies.value ? wantedFamilies.value.split(' ') : []
      satFamilies.value = new Set([...satFamilies.value].filter(f => still.includes(f)))
    }, 320)
  }
}, { immediate: true })

/* Focus on a satellite is focus on its parent's family. */
const linked = id => Boolean(focusFam.value) && Boolean(layout.value.adjacency.get(focusFam.value)?.has(famId(id)))
function isNear(id) {
  if (!focusFam.value) return true
  const g = famId(id)
  return g === focusFam.value || g === pointedFam.value || linked(id)
}

/* The focus's own lines light; lines among what it links to stay as they
   were, so the group still reads as one; the rest go quiet. */
function edgeState(edge) {
  const f = focusFam.value
  const rest = edge.explicit ? 'explicit' : edge.weak ? 'weak' : 'rest'
  if (!f) return rest
  if (edge.source === f || edge.target === f) return 'lit'
  if (edge.source === pointedFam.value || edge.target === pointedFam.value) return 'touched'
  return linked(edge.source) && linked(edge.target) ? rest : 'far'
}

function pick(id, e) {
  if (swallowClick) return
  if (e?.type === 'click') holdHover(e)
  emit('select', props.selectedId === id ? null : id)
}

function clearPick(e) {
  if (swallowClick) return
  holdHover(e)
  emit('select', null)
}

/* Tabbing to an item off screen brings it into view. */
function onNodeFocus(id) {
  focusedId.value = id
  setHover(id)
  /* A press gives focus too: moving then would pull the item from under it. */
  if (!stage.value?.querySelector('.node:focus-visible')) return
  const p = points.value.get(famId(id))
  if (!p) return
  if (p.x < 60 || p.x > size.w - 60 || p.y < 60 || p.y > size.h - CONTROLS - 60) {
    before = null
    moveTo(clampPan({ k: cam.k, x: cam.x + size.w / 2 - p.x, y: cam.y + (size.h - CONTROLS) / 2 - p.y }))
  }
}

function onNodeBlur() {
  focusedId.value = null
  setHover(null)
}

/* Whatever still removes a node from under the pointer or the focus (a new
   layout, a satellite folding away) must not leave things stuck: a hover on
   something no longer drawn is dropped, and focus lost with its node goes to
   the graph itself, where + − 0 and the arrows still work. */
const drawnIds = computed(() => {
  const ids = new Set(layout.value.nodes.map(n => n.id))
  for (const list of satPoints.value.values()) for (const x of list) ids.add(x.id)
  return ids
})
watch(drawnIds, ids => {
  if (hoveredId.value && !ids.has(hoveredId.value)) setHover(null)
  if (focusedId.value && !ids.has(focusedId.value)) focusedId.value = null
})
/* The element inside the graph that last took focus. A node removed while
   focused (a new layout re-renders them all) takes focus with it to
   <body>: Chrome fires a blur as it goes, other browsers may not. Either
   way, once any focus move in progress has landed (Tab can remove the node
   it leaves), look: if that element is gone and nothing else has focus,
   focus the graph. A node that is still there lost focus on purpose. */
let focusedEl = null
let rescueTimer = 0
function checkFocus() {
  clearTimeout(rescueTimer)
  rescueTimer = setTimeout(() => {
    if (!focusedEl) return
    const el = document.activeElement
    if (focusedEl.isConnected) {
      if (el !== focusedEl) focusedEl = null
      return
    }
    focusedEl = null
    if (stage.value && (!el || el === document.body)) stage.value.focus({ preventScroll: true })
  }, 0)
}
function onFocusIn(e) { focusedEl = e.target === stage.value ? null : e.target }
function onFocusOut(e) { if (!stage.value?.contains(e.relatedTarget)) checkFocus() }
onUpdated(() => { if (focusedEl) checkFocus() })

/* A faint ruled ground that moves with the drawing. */
const grid = computed(() => {
  let step = 100 * cam.k
  while (step < 36) step *= 2
  const xs = [], ys = []
  for (let x = ((cam.x % step) + step) % step; x < size.w; x += step) xs.push(x)
  for (let y = ((cam.y % step) + step) % step; y < size.h; y += step) ys.push(y)
  return { xs, ys }
})

/* ── wiring ───────────────────────────────────────────────────────────── */

/* Where the control strip sits, so labels keep out from under it. */
const controls = ref(null)
function measureControls() {
  if (!controls.value || !stage.value) return
  const s = stage.value.getBoundingClientRect()
  const c = controls.value.getBoundingClientRect()
  controlsBox.value = { x0: c.left - s.left - 6, y0: c.top - s.top - 4, x1: c.right - s.left, y1: c.bottom - s.top }
}

let ro = null
onMounted(() => {
  ro = new ResizeObserver(([entry]) => {
    const { width, height } = entry.contentRect
    const changed = Math.abs(width - size.w) > 1 || Math.abs(height - size.h) > 1
    size.w = width
    size.h = height
    if (changed) {
      fitView(false)
      /* A pinned item stays framed as the window changes. */
      if (props.selectedId) { frameItem(props.selectedId, { animate: false }); before = wholeView() }
      measureControls()
    }
  })
  ro.observe(stage.value)
  measureControls()
  stage.value.addEventListener('wheel', onWheel, { passive: false })
  /* Asked for by name: `ready` can come before anything has used the serif. */
  document.fonts?.load('13px Newsreader').then(() => { fontsReady.value += 1 }, () => {})
})
onBeforeUnmount(() => {
  ro?.disconnect()
  stage.value?.removeEventListener('wheel', onWheel)
  stopGlide()
  stopWheel()
  cancelAnimationFrame(nudgeTween)
  clearTimeout(restTimer)
  clearTimeout(foldTimer)
  clearTimeout(rescueTimer)
})

defineExpose({ fitView })
</script>

<template>
  <div
    ref="stage"
    class="stage"
    :class="{ dragging, pinned: pinFam }"
    tabindex="0"
    aria-label="Graph of the collection. Scroll or drag to move, pinch or press plus and minus to zoom, 0 to fit."
    @pointerdown="onPointerDown"
    @pointermove="onPointerMove"
    @pointerup="onPointerUp"
    @pointercancel="onPointerUp"
    @dblclick="onDblClick"
    @keydown="onKey"
    @focusin="onFocusIn"
    @focusout="onFocusOut"
  >
    <svg v-if="size.w" :width="size.w" :height="size.h" :viewBox="`0 0 ${size.w} ${size.h}`" role="group"
         aria-label="Each point is one item; lines join the most similar.">

      <!-- empty ground clears the pin — the way out of a focused view. -->
      <rect class="backdrop" x="0" y="0" :width="size.w" :height="size.h" fill="transparent" @click="clearPick" />

      <g class="rule" aria-hidden="true">
        <line v-for="x in grid.xs" :key="`v${x}`" :x1="x" y1="0" :x2="x" :y2="size.h" />
        <line v-for="y in grid.ys" :key="`h${y}`" x1="0" :y1="y" :x2="size.w" :y2="y" />
      </g>

      <g :key="`e${generation}`" class="edges" aria-hidden="true">
        <template v-for="edge in screenEdges" :key="`g-${edge.key}`">
          <path
            v-if="edge.ghost"
            class="ghost"
            :class="edgeState(edge)"
            :style="{ animationDelay: `${(edge.i % 7) * 70 + 200}ms` }"
            :d="edge.ghost"
          />
        </template>
        <path
          v-for="edge in screenEdges"
          :key="edge.key"
          class="edge"
          :class="edgeState(edge)"
          :style="{ animationDelay: `${(edge.i % 7) * 70}ms` }"
          :d="edge.d"
        />
      </g>

      <g :key="`n${generation}`" class="nodes">
        <template v-for="node in layout.nodes" :key="node.id">
        <g
          class="node"
          :class="{ dim: !isNear(node.id), on: node.id === selectedId, near: linked(node.id) }"
          :data-id="node.id"
          role="button"
          tabindex="0"
          :aria-label="`${node.title}${node.year ? `, ${node.year}` : ''}${node.venue ? `, ${node.venue}` : ''}`"
          :aria-pressed="node.id === selectedId"
          @click="pick(node.id, $event)"
          @keydown.enter.prevent="pick(node.id)"
          @keydown.space.prevent="pick(node.id)"
          @mouseenter="onEnter(node.id, $event)"
          @mouseleave="setHover(null)"
          @focus="onNodeFocus(node.id)"
          @blur="onNodeBlur"
        >
          <circle class="hit" :cx="points.get(node.id).x" :cy="points.get(node.id).y" :r="node.r + 12" />
          <rect
            v-if="labelFor.get(node.id)"
            class="hit"
            :x="labelFor.get(node.id).box.x0 - 4" :y="labelFor.get(node.id).box.y0 - 3"
            :width="labelFor.get(node.id).box.x1 - labelFor.get(node.id).box.x0 + 8"
            :height="labelFor.get(node.id).box.y1 - labelFor.get(node.id).box.y0 + 6"
          />
          <!-- Its showings: paler copies, behind the dot at rest, fanned out
               beside it on focus. Only the offset moves, so they glide out
               without trailing the camera. -->
          <g
            v-if="satsOf(node.id).length"
            class="copies"
            :style="{ transform: `translate(${points.get(node.id).x}px, ${points.get(node.id).y}px)` }"
            aria-hidden="true"
          >
            <g
              v-for="(sat, i) in satsOf(node.id)"
              :key="sat.id"
              class="copy"
              :class="{ out: satFamilies.has(node.id), on: sat.id === selectedId }"
              :style="{ transform: `translate(${sat.dx}px, ${sat.dy}px)`, '--depth': i }"
            >
              <circle :r="sat.r" :style="{ fill: sat.colour }" />
            </g>
          </g>
          <circle class="halo" :cx="points.get(node.id).x" :cy="points.get(node.id).y" :r="node.r + 4" />
          <circle
            class="dot"
            :class="{ ring: node.ring, own: node.realm === 'own' }"
            :style="{ '--dot': node.colour }"
            :cx="points.get(node.id).x" :cy="points.get(node.id).y" :r="node.r"
          />
        </g>
        <!-- A work's satellites follow it, in the drawing and in tab order. -->
        <g
          v-for="sat in satsOf(node.id)"
          :key="sat.id"
          class="node sat"
          :class="{ dim: !isNear(sat.id), on: sat.id === selectedId, live: satFamilies.has(node.id) }"
          :data-id="sat.id"
          role="button"
          tabindex="0"
          :aria-label="`${sat.item.title}${sat.year ? `, ${sat.year}` : ''}${sat.venue ? `, ${sat.venue}` : ''}`"
          :aria-pressed="sat.id === selectedId"
          @click="pick(sat.id, $event)"
          @keydown.enter.prevent="pick(sat.id)"
          @keydown.space.prevent="pick(sat.id)"
          @mouseenter="onEnter(sat.id, $event)"
          @mouseleave="setHover(null)"
          @focus="onNodeFocus(sat.id)"
          @blur="onNodeBlur"
        >
          <!-- The copy itself is drawn behind the paper; this is its target. -->
          <circle class="hit" :cx="sat.x" :cy="sat.y" :r="sat.r + 1.5" />
          <circle class="halo" :cx="sat.x" :cy="sat.y" :r="sat.r + 4" />
        </g>
        </template>
      </g>


      <!-- Labels sit above every dot and stroke; a hovered one above them all. -->
      <g :key="`l${generation}`" class="labels" aria-hidden="true">
        <template v-for="l in labels" :key="`lead-${l.node.id}`">
          <line
            v-if="l.leader"
            class="leader"
            :class="{ dim: !isNear(l.node.id), on: l.node.id === selectedId }"
            :x1="l.leader.x1" :y1="l.leader.y1" :x2="l.leader.x2" :y2="l.leader.y2"
          />
        </template>
        <text
          v-for="l in labels"
          :key="`${l.node.id}-${l.forced ? 'forced' : l.slot}`"
          class="label"
          :class="{ dim: !isNear(l.node.id), on: l.node.id === selectedId, forced: l.forced || l.crowded, hot: l.node.id === hoveredId }"
          :x="l.lx" :y="l.ly" :text-anchor="l.anchor"
        >
          <!-- The year leads the first line, so that line has one x between them. -->
          <tspan v-if="l.node.tag" class="kicker" :x="l.lx"><tspan :class="l.node.year ? 'year' : 'venue'">{{ l.node.tag }}</tspan></tspan><tspan
            v-for="(line, i) in (l.full ? l.node.lines : l.node.short)"
            :key="i"
            class="title"
            :x="i || !l.node.tag ? l.lx : null"
            :dx="i || !l.node.tag ? null : TAG_GAP"
            :dy="i ? TITLE_LINE : null"
          >{{ line }}</tspan>
        </text>
        <text
          v-for="l in satLabels"
          :key="`sat-${l.sat.id}`"
          class="label sat-label"
          :class="{ dim: !isNear(l.sat.id), on: l.sat.id === selectedId, hot: l.sat.id === hoveredId }"
          :x="l.lx" :y="l.ly" :text-anchor="l.anchor"
        ><tspan class="kicker"><tspan
          v-if="l.sat.year" class="year">{{ l.sat.year }}</tspan><tspan
          v-if="l.sat.venue" class="venue">{{ l.sat.year ? ' · ' : '' }}{{ l.sat.venue }}</tspan></tspan></text>
      </g>
    </svg>

    <div ref="controls" class="controls" @dblclick.stop>
      <slot name="controls" />
      <span class="zoom" role="group" aria-label="Zoom and detail">
        <button type="button" :disabled="!canZoomOut" aria-label="Zoom out" title="Zoom out (−)" @click="zoomBy(1 / 1.4)">−</button>
        <span v-if="counts.length > 1" class="steps">
          <button
            v-for="(n, i) in counts"
            :key="i"
            type="button"
            class="step"
            :class="{ on: i <= level }"
            :aria-pressed="i === level"
            :aria-label="levelTitle(i)"
            :title="levelTitle(i)"
            @click="showLevel(i)"
          ><i /></button>
        </span>
        <button type="button" :disabled="!canZoomIn" aria-label="Zoom in" title="Zoom in (+)" @click="zoomBy(1.4)">+</button>
        <button type="button" class="fit" aria-label="Fit to window" title="Fit to window (0)" @click="fitView()">fit</button>
      </span>
    </div>

    <p v-if="!items.length" class="empty">nothing here yet</p>
  </div>
</template>

<style scoped>
.stage {
  position: relative;
  height: 100%;
  min-width: 0;
  overflow: hidden;
  cursor: grab;
  touch-action: none;
  user-select: none;
}
.stage.dragging { cursor: grabbing; }
.stage:focus { outline: none; }
.stage:focus-visible { box-shadow: inset 0 0 0 1px var(--cool-hairline); }
.stage svg { display: block; }

.rule line { stroke: var(--page-ink); stroke-width: 0.5; opacity: 0.035; }

/* Edges are filled slivers — brushstrokes that taper into each node. */
.edge {
  fill: var(--page-ink);
  stroke: none;
  opacity: 0.2;
  transition: opacity 0.2s, fill 0.2s;
}
/* An explicit `connects` is a little darker at rest; colour is kept for touch. */
.edge.explicit { opacity: 0.34; }
/* A weak pair only stands in where an item has nothing stronger on show. */
.edge.weak { opacity: 0.1; }
.edge.lit { fill: var(--accent-blue); opacity: 0.8; }
.edge.touched { opacity: 0.36; }
.edge.far { opacity: 0.08; }

/* The hairline retrace some edges carry. */
.ghost {
  fill: none;
  stroke: var(--page-ink);
  stroke-width: 0.6;
  opacity: 0.13;
  transition: opacity 0.2s, stroke 0.2s;
}
.ghost.weak { opacity: 0.06; }
.ghost.lit { stroke: var(--accent-blue); opacity: 0.4; }
.ghost.far { opacity: 0.04; }

/* Quiet, not gone. Pointing at something only softens the rest, after a beat,
   so crossing the graph doesn't make it flicker; a pin quiets them further. */
.node { cursor: pointer; transition: opacity 0.25s; }
.node.dim { opacity: 0.6; transition-delay: 0.08s; }
.pinned .node.dim { opacity: 0.4; transition-delay: 0s; }
.node:focus { outline: none; }
.hit { fill: transparent; }

/* Colour is realm (own work in ink, loved things in their form's hue), size
   and fill are tier. A thin ink edge keeps pale hues reading as dots. */
.dot {
  fill: var(--dot);
  stroke: var(--page-ink);
  stroke-opacity: 0.35;
  stroke-width: 0.75;
}
/* A single appearance (a talk, poster or service of its own): a small solid
   dot, a shade lighter than a paper. No hollow rings (Sara, 2026-11-16). */
.dot.ring {
  fill-opacity: 0.5;
  stroke: none;
}

/* A talk or poster of a paper: a paler copy of the paper's dot. At rest the
   copies hide half behind it, each paler than the last; focused, they fan
   out beside it. Their targets only answer while they are out. */
.copy {
  opacity: calc(0.3 - var(--depth) * 0.1);
  transition: transform 0.28s cubic-bezier(0.2, 0.7, 0.2, 1), opacity 0.2s;
}
.copy circle { stroke: none; }
.copy.out { opacity: 0.42; }
.copy.out.on { opacity: 0.75; }
.sat:not(.live) { pointer-events: none; }
.sat:not(.live) .halo { opacity: 0 !important; }
@media (prefers-reduced-motion: reduce) { .copy { transition: none; } }

/* Blue means what you touch: a halo round the pinned dot, ink for hover. */
.halo {
  pointer-events: none;
  fill: none;
  stroke: var(--page-ink);
  stroke-width: 2;
  opacity: 0;
  transition: opacity 0.16s, stroke 0.16s;
}
.node:hover .halo,
.node:focus-visible .halo { opacity: 0.5; }
/* What a pin links to wears a fine ring of the same blue. */
.pinned .node.near .halo { stroke: var(--accent-blue); stroke-width: 1.25; opacity: 0.55; }
.node.on .halo { stroke: var(--accent-blue); opacity: 1; }


.label {
  pointer-events: none;
  /* A halo in the ground colour keeps text legible where an edge passes behind. */
  paint-order: stroke fill;
  stroke: var(--page-bg);
  stroke-width: 5px;
  stroke-linejoin: round;
  transition: opacity 0.25s;
}
.label.dim { opacity: 0.6; transition-delay: 0.08s; }
/* A pin names itself and what it links to, and nothing else. */
.pinned .label.dim { opacity: 0; transition-delay: 0s; }
/* The hairline from a dot to a label set a little way off. */
.leader { stroke: var(--page-ink); stroke-width: 0.75; opacity: 0.4; transition: opacity 0.18s; }
.leader.dim { opacity: 0; }
.leader.on { stroke: var(--accent-blue); opacity: 0.8; }
/* A label shown only because it is hovered gets a wider halo: it may sit over others. */
.label.forced { stroke-width: 9px; }
.label .kicker {
  font-family: var(--page-sans);
  font-size: 11px;
  letter-spacing: 0.02em;
  font-variant-numeric: tabular-nums;
}
.label .year { font-weight: 600; fill: var(--page-ink); }
.label .venue { font-weight: 400; fill: var(--page-dim); }
.label .title {
  font-family: var(--page-serif);
  font-size: 13px;
  fill: var(--page-ink);
  opacity: 0.86;
}
.label.hot .title,
.label.on .title { opacity: 1; }
.label.on .year { fill: var(--accent-blue); }

/* One quiet strip in the corner: find, then zoom with its detail steps. */
.controls {
  position: absolute;
  right: 0;
  bottom: 0;
  display: flex;
  align-items: center;
  gap: 14px;
  padding: 6px 0 4px 12px;
  background: var(--page-bg);
  font-family: var(--page-sans);
  font-size: 13px;
  cursor: default;
}
.zoom { display: inline-flex; align-items: center; gap: 2px; }
.zoom button {
  min-width: 24px;
  height: 24px;
  padding: 0 4px;
  background: none;
  border: none;
  font: inherit;
  font-size: 15px;
  line-height: 1;
  color: var(--page-dim);
  cursor: pointer;
  transition: color 0.15s;
}
.zoom button.fit { font-size: 13px; padding-left: 8px; }
/* How much is on show, filling left to right as you zoom in. */
.steps { display: inline-flex; align-items: center; }
.zoom button.step { min-width: 0; width: 11px; padding: 0; display: inline-flex; align-items: center; justify-content: center; }
.step i {
  display: block;
  width: 5px;
  height: 5px;
  border-radius: 50%;
  background: var(--cool-hairline);
  transition: background 0.2s;
}
.step.on i { background: var(--page-dim); }
.step[aria-pressed="true"] i { background: var(--page-ink); }
.zoom button.step:hover i { background: var(--page-ink); }
.zoom button:hover:not(:disabled) { color: var(--page-ink); }
.zoom button:disabled { opacity: 0.35; cursor: default; }
.zoom button:focus-visible { outline: 1px solid var(--accent-blue); outline-offset: 1px; }

.empty {
  position: absolute;
  inset: 0;
  display: flex;
  align-items: center;
  justify-content: center;
  margin: 0;
  font-family: var(--page-sans);
  font-size: 14px;
  color: var(--page-dim);
  pointer-events: none;
}

/* The drawing arrives as a drawing being made — once, then still. A label
   that zooming makes room for fades in. */
@media (prefers-reduced-motion: no-preference) {
  .edges .edge, .edges .ghost { animation: settle 0.9s ease-out backwards; }
  .nodes { animation: settle 0.5s 0.2s ease-out backwards; }
  .labels .label { animation: settle 0.25s ease-out backwards; }
  @keyframes settle { from { opacity: 0; } }
}
</style>
