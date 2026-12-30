/* How the graph's camera moves. Pure, so check-threads can pin the rules
   down. screen = world × k + (x, y), as in GraphView. See DESIGN.md,
   "Steady movement". */

const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v))

/* The most a pin zooms in, as a share of the zoom now and of the fit. It
   stays under the 1.3× that crosses a detail step, so pinning from the
   fitted view never brings in new dots. */
export const PIN_ZOOM = 1.25

/* Where the camera goes when an item is pinned: a small zoom about the item
   itself, so it stays under the pointer, then only the slide needed to bring
   what it links to into view.

   `at` is the item and `box` its neighbourhood, in world units; `cam` the
   camera now; `size` the stage in px. Returns the camera to move to, or null
   to stay put. */
export function frameCamera({ at, box, cam, size, fitK, maxK, margin = { x: 130, y: 64 }, controls = 20 }) {
  const area = {
    x0: Math.min(margin.x, size.w * 0.25), x1: size.w - Math.min(margin.x, size.w * 0.25),
    y0: Math.min(margin.y, size.h * 0.25), y1: size.h - controls - Math.min(margin.y, size.h * 0.25),
  }
  const bw = box.x1 - box.x0, bh = box.y1 - box.y0
  /* The zoom at which the whole neighbourhood just fits. */
  const room = Math.min(bw > 0 ? (area.x1 - area.x0) / bw : Infinity, bh > 0 ? (area.y1 - area.y0) / bh : Infinity)
  /* In by a little, never on top of a zoom already past it; out by no more. */
  const hi = Math.min(maxK, Math.max(cam.k, Math.min(cam.k, fitK) * PIN_ZOOM))
  const k = clamp(room, cam.k > fitK ? Math.max(fitK, cam.k / PIN_ZOOM) : cam.k, hi)

  const slide = (p, b0, b1, c, lo, up) => {
    const s = clamp(p * cam.k + c, lo, up)   // the item stays where it is on screen, if it is on screen
    const o = s - p * k
    const a = b0 * k + o, b = b1 * k + o
    if (b - a > up - lo) return o            // too big to show whole: keep to the item
    return a < lo ? o + lo - a : b > up ? o + up - b : o
  }
  const to = {
    k,
    x: slide(at.x, box.x0, box.x1, cam.x, area.x0, area.x1),
    y: slide(at.y, box.y0, box.y1, cam.y, area.y0, area.y1),
  }
  const moved = Math.hypot(at.x * to.k + to.x - at.x * cam.k - cam.x, at.y * to.k + to.y - at.y * cam.k - cam.y)
  return Math.abs(k / cam.k - 1) < 0.02 && moved < 3 ? null : to
}

/* How long a glide takes: longer the further it goes. */
export function glideMs(from, to, at = { x: 0, y: 0 }) {
  const far = Math.hypot(at.x * to.k + to.x - at.x * from.k - from.x, at.y * to.k + to.y - at.y * from.k - from.y)
  return clamp(350 + far * 0.3, 350, 620)
}

export const smooth = t => { const u = clamp(t, 0, 1); return u * u * (3 - 2 * u) }

/* The camera part of the way there. The slide keeps step with the zoom, so
   a zoom about a point holds that point still the whole way. */
export function onTheWay(from, to, t) {
  if (t >= 1) return { k: to.k, x: to.x, y: to.y }
  const u = smooth(t)
  const k = from.k * (to.k / from.k) ** u
  const w = Math.abs(to.k / from.k - 1) > 1e-3 ? (k - from.k) / (to.k - from.k) : u
  return { k, x: from.x + (to.x - from.x) * w, y: from.y + (to.y - from.y) * w }
}

/* What a wheel event does: a pinch or a mouse wheel zooms, a trackpad's
   two-finger scroll moves the graph. Events of one gesture keep its kind, so
   a scroll that drifts never turns into a zoom. (As in Sara's music app.) A
   trackpad reports pixel deltas with wheelDeltaY = −3 × deltaY; a wheel
   reports lines, or notches of 120. */
export const GESTURE_MS = 200
export function wheelIntent(e, last = null, now = 0) {
  if (e.ctrlKey) return 'zoom'
  if (last && now - last.at < GESTURE_MS) return last.kind
  if (e.deltaMode === 1) return 'zoom'
  if (e.deltaX) return 'pan'
  if (e.wheelDeltaY) {
    if (e.wheelDeltaY === -3 * e.deltaY) return 'pan'
    if (e.wheelDeltaY % 120 === 0) return 'zoom'
    const ratio = -e.wheelDeltaY / e.deltaY
    return ratio >= 2 && ratio <= 4.5 ? 'pan' : 'zoom'
  }
  return Number.isInteger(e.deltaY) && Math.abs(e.deltaY) >= 50 ? 'zoom' : 'pan'
}

/* Small, temporary shifts round a pinned item, in screen px: it and what it
   links to make room for their names, and other dots step out from under
   them. `marks` are { id, x, y, box, fixed, lifted } with `box` the dot (and,
   when lifted, its name). Nothing goes further than `max` from its own place,
   and the pinned item doesn't move. Returns id → { dx, dy }. */
export function stepApart(marks, { max = 22, gap = 6, passes = 30 } = {}) {
  const off = marks.map(() => ({ dx: 0, dy: 0 }))
  const push = (i, dx, dy) => {
    const o = off[i]
    o.dx += dx; o.dy += dy
    const d = Math.hypot(o.dx, o.dy)
    if (d > max) { o.dx *= max / d; o.dy *= max / d }
  }
  for (let pass = 0; pass < passes; pass++) {
    let moved = false
    for (let i = 0; i < marks.length; i++) {
      for (let j = i + 1; j < marks.length; j++) {
        const a = marks[i], b = marks[j]
        if (!a.lifted && !b.lifted) continue
        const A = a.box, B = b.box, p = off[i], q = off[j]
        const ox = Math.min(A.x1 + p.dx, B.x1 + q.dx) - Math.max(A.x0 + p.dx, B.x0 + q.dx) + gap
        const oy = Math.min(A.y1 + p.dy, B.y1 + q.dy) - Math.max(A.y0 + p.dy, B.y0 + q.dy) + gap
        if (ox <= 0.5 || oy <= 0.5) continue
        const share = a.fixed ? 0 : b.fixed ? 1 : 0.5
        const mid = (s, o, k0, k1, d) => (s[k0] + s[k1]) / 2 + o[d]
        if (oy <= ox) {
          const dir = mid(A, p, 'y0', 'y1', 'dy') <= mid(B, q, 'y0', 'y1', 'dy') ? -1 : 1
          push(i, 0, dir * oy * share); push(j, 0, -dir * oy * (1 - share))
        } else {
          const dir = mid(A, p, 'x0', 'x1', 'dx') <= mid(B, q, 'x0', 'x1', 'dx') ? -1 : 1
          push(i, dir * ox * share, 0); push(j, -dir * ox * (1 - share), 0)
        }
        moved = true
      }
    }
    if (!moved) break
  }
  return new Map(marks.map((m, i) => [m.id, off[i]]).filter(([, o]) => Math.hypot(o.dx, o.dy) > 0.5))
}
