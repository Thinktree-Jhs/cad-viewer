/* 도면 데이터(DwgDatabase) → 화면에 그릴 수 있는 장면(Scene)으로 변환
 * - 블록(INSERT)을 재귀적으로 펼쳐 월드 좌표계의 Path2D로 만든다.
 * - 레이어·색·텍스트를 따로 모아 레이어 켜기/끄기와 배경 전환이 빠르게 동작한다.
 * - 파일은 이 단계까지 전부 브라우저 메모리 안에서만 다룬다.
 */
import { aciToken, hexToken, trueColorToHex } from './colors.js';

const TAU = Math.PI * 2;
const EPS = 1e-9;

/* ---------------- 2D 아핀 행렬 [a,b,c,d,e,f] ---------------- */
const ID = [1, 0, 0, 1, 0, 0];

function mul(m, n) {
  return [
    m[0] * n[0] + m[2] * n[1],
    m[1] * n[0] + m[3] * n[1],
    m[0] * n[2] + m[2] * n[3],
    m[1] * n[2] + m[3] * n[3],
    m[0] * n[4] + m[2] * n[5] + m[4],
    m[1] * n[4] + m[3] * n[5] + m[5],
  ];
}
function isIdentity(m) {
  return m[0] === 1 && m[1] === 0 && m[2] === 0 && m[3] === 1 && m[4] === 0 && m[5] === 0;
}
function tx(m, x, y) {
  return [m[0] * x + m[2] * y + m[4], m[1] * x + m[3] * y + m[5]];
}
/** 회전+균일 확대만 있는 행렬이면 {s, det, phi}, 아니면 null */
function similarity(m) {
  const sx = Math.hypot(m[0], m[1]);
  const sy = Math.hypot(m[2], m[3]);
  if (sx < EPS) return null;
  const dot = m[0] * m[2] + m[1] * m[3];
  if (Math.abs(dot) > 1e-6 * sx * sy) return null;
  if (Math.abs(sx - sy) > 1e-6 * sx) return null;
  return { s: sx, det: m[0] * m[3] - m[1] * m[2] >= 0 ? 1 : -1, phi: Math.atan2(m[1], m[0]) };
}

/* ---------------- B-spline (libredwg-web의 evaluateBSpline과 동일한 De Boor) ---------------- */
function evalBSpline(t, degree, pts2, knots, weights) {
  const n = pts2.length;
  if (n === 0 || degree < 1 || degree > n - 1) return null;
  const w = weights && weights.length === n ? weights : null;
  const k = knots && knots.length === n + degree + 1 ? knots : null;
  if (!k) {
    const auto = [];
    for (let i = 0; i < n + degree + 1; i++) auto.push(i);
    return evalBSpline(t, degree, pts2, auto, w);
  }
  const dom0 = degree;
  const dom1 = k.length - 1 - degree;
  const low = k[dom0];
  const high = k[dom1];
  let u = t * (high - low) + low;
  u = Math.max(low, Math.min(high, u));
  let s = dom0;
  for (; s < dom1; s++) if (u >= k[s] && u <= k[s + 1]) break;

  const v = new Array(n);
  for (let i = 0; i < n; i++) {
    const wi = w ? w[i] : 1;
    v[i] = [pts2[i][0] * wi, pts2[i][1] * wi, wi];
  }
  for (let l = 1; l <= degree + 1; l++) {
    for (let i = s; i > s - degree - 1 + l; i--) {
      const denom = k[i + degree + 1 - l] - k[i];
      const a = denom === 0 ? 0 : (u - k[i]) / denom;
      v[i][0] = (1 - a) * v[i - 1][0] + a * v[i][0];
      v[i][1] = (1 - a) * v[i - 1][1] + a * v[i][1];
      v[i][2] = (1 - a) * v[i - 1][2] + a * v[i][2];
    }
  }
  const d = v[s][2] || 1;
  return [v[s][0] / d, v[s][1] / d];
}

/* ---------------- 보조: 호/타원 점 샘플 ---------------- */
function arcPoint(cx, cy, r, a) {
  return [cx + r * Math.cos(a), cy + r * Math.sin(a)];
}
function sweepSteps(sweep) {
  return Math.max(4, Math.min(96, Math.ceil((Math.abs(sweep) / (Math.PI / 2)) * 8)));
}

/**
 * LWPOLYLINE 등에서 bulge(볼록도) 세그먼트의 중심·반지름·시작각·스윕을 계산.
 * bulge = tan(포함각/4), 양수면 반시계.
 */
function bulgeArc(x1, y1, x2, y2, bulge) {
  const theta = 4 * Math.atan(bulge);
  const dx = x2 - x1;
  const dy = y2 - y1;
  const d = Math.hypot(dx, dy);
  if (d < EPS) return null;
  const h = (d / 2) / Math.tan(theta / 2);
  const mx = (x1 + x2) / 2;
  const my = (y1 + y2) / 2;
  const nx = -dy / d;
  const ny = dx / d;
  const cx = mx + nx * h;
  const cy = my + ny * h;
  const r = Math.hypot(x1 - cx, y1 - cy);
  const sa = Math.atan2(y1 - cy, x1 - cx);
  return { cx, cy, r, sa, sweep: theta };
}

/* ==================================================================== */
export function buildScene(db) {
  const layers = [];
  const layerMap = new Map();

  const strokes = new Map(); // key -> { li, token, path }
  const fills = new Map();
  const texts = [];
  const infinites = []; // XLINE / RAY (도면 범위를 알기 전에는 길이를 정할 수 없다)
  const points = []; // POINT — 화면에 작은 점으로 그린다
  const unsupported = new Map();

  const bbox = { minX: Infinity, minY: Infinity, maxX: -Infinity, maxY: -Infinity };
  let primitives = 0;
  let entityCount = 0;

  /* ---- 좌표 범위 ---- */
  function addPt(x, y) {
    if (x < bbox.minX) bbox.minX = x;
    if (y < bbox.minY) bbox.minY = y;
    if (x > bbox.maxX) bbox.maxX = x;
    if (y > bbox.maxY) bbox.maxY = y;
  }

  /* ---- 레이어 ---- */
  function layerFor(name) {
    const key = name == null || name === '' ? '0' : String(name);
    let i = layerMap.get(key);
    if (i === undefined) {
      i = layers.length;
      layerMap.set(key, i);
      layers.push({ name: key, token: '7', visible: true, count: 0 });
    }
    return i;
  }
  for (const l of db.tables?.LAYER?.entries ?? []) {
    const i = layerFor(l.name);
    const ci = l.colorIndex;
    layers[i].token = ci === 7 || ci == null ? '7' : l.color > 0 && l.color <= 0xffffff ? hexToken(trueColorToHex(l.color)) : aciToken(ci);
    layers[i].visible = !l.off && !l.frozen;
  }

  /* ---- 색 ---- */
  function tokenOf(entity, layerToken, parentToken) {
    if (entity.color != null && entity.color > 0 && entity.color <= 0xffffff) {
      return hexToken(trueColorToHex(entity.color));
    }
    const ci = entity.colorIndex;
    if (ci == null || ci === 256) return layerToken;
    if (ci === 0) return parentToken || layerToken;
    if (ci < 0) return layerToken;
    return aciToken(ci);
  }

  function bucket(map, li, token) {
    const key = li + '|' + token;
    let b = map.get(key);
    if (!b) {
      b = { li, token, path: new Path2D() };
      map.set(key, b);
    }
    return b.path;
  }
  const strokePath = (li, token) => {
    layers[li].count++;
    primitives++;
    return bucket(strokes, li, token);
  };
  const fillPath = (li, token) => {
    layers[li].count++;
    primitives++;
    return bucket(fills, li, token);
  };

  /* ---- 기본 도형 ---- */
  function line(m, x1, y1, x2, y2, li, token, noBBox = false) {
    const p = strokePath(li, token);
    if (isIdentity(m)) {
      p.moveTo(x1, y1);
      p.lineTo(x2, y2);
      if (!noBBox) {
        addPt(x1, y1);
        addPt(x2, y2);
      }
    } else {
      const a = tx(m, x1, y1);
      const b = tx(m, x2, y2);
      p.moveTo(a[0], a[1]);
      p.lineTo(b[0], b[1]);
      if (!noBBox) {
        addPt(a[0], a[1]);
        addPt(b[0], b[1]);
      }
    }
  }

  function polySeg(m, x1, y1, x2, y2, bulge, path) {
    if (!bulge) {
      if (isIdentity(m)) {
        path.lineTo(x2, y2);
        addPt(x2, y2);
      } else {
        const b = tx(m, x2, y2);
        path.lineTo(b[0], b[1]);
        addPt(b[0], b[1]);
      }
      return;
    }
    const arc = bulgeArc(x1, y1, x2, y2, bulge);
    if (!arc) return;
    const steps = sweepSteps(arc.sweep);
    for (let i = 1; i <= steps; i++) {
      const a = arc.sa + (arc.sweep * i) / steps;
      const [px, py] = arcPoint(arc.cx, arc.cy, arc.r, a);
      const p = isIdentity(m) ? [px, py] : tx(m, px, py);
      path.lineTo(p[0], p[1]);
      addPt(p[0], p[1]);
    }
  }

  /** vertices: [{x,y,bulge?}] */
  function polyline(m, verts, closed, li, token, target) {
    if (!verts || verts.length < 2) return;
    const p = target || strokePath(li, token);
    const first = isIdentity(m) ? [verts[0].x, verts[0].y] : tx(m, verts[0].x, verts[0].y);
    p.moveTo(first[0], first[1]);
    addPt(first[0], first[1]);
    for (let i = 1; i < verts.length; i++) {
      polySeg(m, verts[i - 1].x, verts[i - 1].y, verts[i].x, verts[i].y, verts[i - 1].bulge, p);
    }
    if (closed) {
      const last = verts[verts.length - 1];
      polySeg(m, last.x, last.y, verts[0].x, verts[0].y, last.bulge, p);
      p.closePath();
    }
  }

  function circle(m, cx, cy, r, li, token) {
    const p = strokePath(li, token);
    const sim = similarity(m);
    if (sim) {
      const c = tx(m, cx, cy);
      const rr = r * sim.s;
      p.moveTo(c[0] + rr, c[1]);
      p.arc(c[0], c[1], rr, 0, TAU);
      addPt(c[0] - rr, c[1] - rr);
      addPt(c[0] + rr, c[1] + rr);
      return;
    }
    const steps = 48;
    for (let i = 0; i <= steps; i++) {
      const a = (TAU * i) / steps;
      const q = tx(m, cx + r * Math.cos(a), cy + r * Math.sin(a));
      if (i === 0) p.moveTo(q[0], q[1]);
      else p.lineTo(q[0], q[1]);
      addPt(q[0], q[1]);
    }
    p.closePath();
  }

  function arc(m, cx, cy, r, sa, ea, li, token) {
    let sweep = ea - sa;
    while (sweep <= EPS) sweep += TAU;
    if (sweep > TAU) sweep = TAU;
    const p = strokePath(li, token);
    const sim = similarity(m);
    if (sim) {
      const c = tx(m, cx, cy);
      const rr = r * sim.s;
      const start = sim.det > 0 ? sa + sim.phi : sim.phi - (sa + sweep);
      p.moveTo(c[0] + rr * Math.cos(start), c[1] + rr * Math.sin(start));
      p.arc(c[0], c[1], rr, start, start + sweep, false);
      addPt(c[0] - rr, c[1] - rr);
      addPt(c[0] + rr, c[1] + rr);
      return;
    }
    const steps = sweepSteps(sweep);
    for (let i = 0; i <= steps; i++) {
      const a = sa + (sweep * i) / steps;
      const q = tx(m, cx + r * Math.cos(a), cy + r * Math.sin(a));
      if (i === 0) p.moveTo(q[0], q[1]);
      else p.lineTo(q[0], q[1]);
      addPt(q[0], q[1]);
    }
  }

  function ellipse(m, cx, cy, vx, vy, ratio, sa, ea, li, token) {
    const rx = Math.hypot(vx, vy);
    if (rx < EPS) return;
    let rot = Math.atan2(vy, vx);
    const ry = Math.abs(rx * (ratio || 1));
    let sweep = ea - sa;
    while (sweep <= EPS) sweep += TAU;
    if (sweep > TAU) sweep = TAU;
    const p = strokePath(li, token);
    const sim = similarity(m);
    const ept = (ecx, ecy, erx, ery, erot, t) => [
      ecx + erx * Math.cos(t) * Math.cos(erot) - ery * Math.sin(t) * Math.sin(erot),
      ecy + erx * Math.cos(t) * Math.sin(erot) + ery * Math.sin(t) * Math.cos(erot),
    ];
    if (sim) {
      const c = tx(m, cx, cy);
      const srx = rx * sim.s;
      const sry = ry * sim.s;
      let start = sa;
      let end = sa + sweep;
      if (sim.det > 0) {
        rot += sim.phi;
      } else {
        rot = sim.phi - rot;
        start = -end;
        end = -sa;
      }
      const sp = ept(c[0], c[1], srx, sry, rot, start);
      p.moveTo(sp[0], sp[1]);
      p.ellipse(c[0], c[1], srx, sry, rot, start, end, false);
      addPt(c[0] - srx, c[1] - sry);
      addPt(c[0] + srx, c[1] + sry);
      return;
    }
    const steps = sweepSteps(sweep) * 2;
    for (let i = 0; i <= steps; i++) {
      const t = sa + (sweep * i) / steps;
      const lx = cx + rx * Math.cos(t) * Math.cos(rot) - ry * Math.sin(t) * Math.sin(rot);
      const ly = cy + rx * Math.cos(t) * Math.sin(rot) + ry * Math.sin(t) * Math.cos(rot);
      const q = tx(m, lx, ly);
      if (i === 0) p.moveTo(q[0], q[1]);
      else p.lineTo(q[0], q[1]);
      addPt(q[0], q[1]);
    }
  }

  function spline(m, controlPoints, knots, degree, weights, li, token) {
    if (!controlPoints || controlPoints.length < 2) return;
    const pts = controlPoints.map((p) => [p.x, p.y]);
    const deg = Math.max(1, Math.min(degree || 3, pts.length - 1));
    const steps = Math.max(16, Math.min(600, (pts.length - 1) * 24));
    const p = strokePath(li, token);
    for (let i = 0; i <= steps; i++) {
      const q = evalBSpline(i / steps, deg, pts, knots, weights);
      if (!q) return;
      const w = isIdentity(m) ? q : tx(m, q[0], q[1]);
      if (i === 0) p.moveTo(w[0], w[1]);
      else p.lineTo(w[0], w[1]);
      addPt(w[0], w[1]);
    }
  }

  function solidFill(m, corners, li, token) {
    const p = fillPath(li, token);
    corners.forEach((c, i) => {
      const q = isIdentity(m) ? [c.x, c.y] : tx(m, c.x, c.y);
      if (i === 0) p.moveTo(q[0], q[1]);
      else p.lineTo(q[0], q[1]);
      addPt(q[0], q[1]);
    });
    p.closePath();
  }

  /* ---- 해치 경계 → 점 목록 ---- */
  function boundaryPolygons(paths) {
    const polys = [];
    for (const path of paths ?? []) {
      const pts = [];
      if (Array.isArray(path.vertices)) {
        const vs = path.vertices;
        if (!vs.length) continue;
        pts.push([vs[0].x, vs[0].y]);
        for (let i = 1; i < vs.length; i++) {
          const b = vs[i - 1].bulge;
          if (b) {
            const arcInfo = bulgeArc(vs[i - 1].x, vs[i - 1].y, vs[i].x, vs[i].y, b);
            if (arcInfo) {
              const steps = sweepSteps(arcInfo.sweep);
              for (let k = 1; k <= steps; k++) {
                const a = arcInfo.sa + (arcInfo.sweep * k) / steps;
                pts.push(arcPoint(arcInfo.cx, arcInfo.cy, arcInfo.r, a));
              }
              continue;
            }
          }
          pts.push([vs[i].x, vs[i].y]);
        }
        if (path.isClosed && vs.length > 1) {
          const last = vs[vs.length - 1];
          const b = last.bulge;
          if (b) {
            const arcInfo = bulgeArc(last.x, last.y, vs[0].x, vs[0].y, b);
            if (arcInfo) {
              const steps = sweepSteps(arcInfo.sweep);
              for (let k = 1; k <= steps; k++) {
                const a = arcInfo.sa + (arcInfo.sweep * k) / steps;
                pts.push(arcPoint(arcInfo.cx, arcInfo.cy, arcInfo.r, a));
              }
            }
          }
        }
      } else if (Array.isArray(path.edges)) {
        for (const e of path.edges) {
          if (e.type === 1 && e.start) {
            if (!pts.length) pts.push([e.start.x, e.start.y]);
            pts.push([e.end.x, e.end.y]);
          } else if (e.type === 2 && e.center) {
            let sweep = (e.endAngle ?? 0) - (e.startAngle ?? 0);
            while (sweep <= EPS) sweep += TAU;
            const steps = sweepSteps(sweep);
            for (let k = 0; k <= steps; k++) {
              const a = e.startAngle + (sweep * k) / steps;
              pts.push(arcPoint(e.center.x, e.center.y, e.radius, a));
            }
          } else if (e.type === 3 && e.center && e.end) {
            const vx = e.end.x - e.center.x;
            const vy = e.end.y - e.center.y;
            const rx = Math.hypot(vx, vy);
            const ry = e.lengthOfMinorAxis ?? rx;
            const rot = Math.atan2(vy, vx);
            let sweep = (e.endAngle ?? TAU) - (e.startAngle ?? 0);
            while (sweep <= EPS) sweep += TAU;
            const steps = sweepSteps(sweep) * 2;
            for (let k = 0; k <= steps; k++) {
              const t = e.startAngle + (sweep * k) / steps;
              pts.push([
                e.center.x + rx * Math.cos(t) * Math.cos(rot) - ry * Math.sin(t) * Math.sin(rot),
                e.center.y + rx * Math.cos(t) * Math.sin(rot) + ry * Math.sin(t) * Math.cos(rot),
              ]);
            }
          } else if (e.type === 4 && e.controlPoints) {
            const cp = e.controlPoints.map((p) => [p.x, p.y]);
            const deg = Math.max(1, Math.min(e.degree || 3, cp.length - 1));
            const steps = Math.max(8, (cp.length - 1) * 12);
            for (let k = 0; k <= steps; k++) {
              const q = evalBSpline(k / steps, deg, cp, e.knots, null);
              if (q) pts.push(q);
            }
          }
        }
      }
      if (pts.length > 2) polys.push(pts);
    }
    return polys;
  }

  /* ---- 텍스트 정리 ---- */
  function cleanMText(raw) {
    if (!raw) return [];
    return String(raw)
      .replace(/\\U\+([0-9A-Fa-f]{4})/g, (_, h) => String.fromCharCode(parseInt(h, 16)))
      .replace(/\\P/g, '\n')
      .replace(/\\~/g, ' ')
      .replace(/\\[LOloKkCcHhWwTtAaQqFf][^;\\]*;/g, '')
      .replace(/\\[A-Za-z]+;/g, '')
      .replace(/\\S[^;]*;/g, (m) => m.replace(/\\S|\^|;/g, ''))
      .replace(/%%(d|p|c|%)/gi, '')
      .replace(/\\\\/g, '\\')
      .replace(/[{}]/g, '')
      .split('\n')
      .map((s) => s.replace(/\s+$/, ''))
      .filter((s, i, arr) => s.length > 0 || (i > 0 && i < arr.length - 1));
  }

  function addText(item) {
    layers[item.li].count++;
    texts.push(item);
    // 글자도 도면 범위에 포함시킨다(표제란 등이 맞춤에서 빠지지 않도록)
    const len = Math.max(...item.lines.map((l) => l.length), 1);
    addPt(item.x, item.y);
    addPt(item.x + len * item.h * 0.6, item.y + item.h * 1.2);
  }

  /* ---- 엔티티 하나 그리기 ---- */
  const blocks = new Map();
  for (const b of db.tables?.BLOCK_RECORD?.entries ?? []) {
    blocks.set(b.name, { base: b.basePoint, entities: b.entities ?? [] });
  }

  function drawBlock(name, m, parentLi, parentToken, depth, stack) {
    const b = blocks.get(name);
    if (!b || depth > 10 || stack.indexOf(name) >= 0) return;
    stack.push(name);
    const base = b.base || { x: 0, y: 0 };
    const bm = mul(m, [1, 0, 0, 1, -base.x, -base.y]);
    for (const e of b.entities ?? []) emit(e, bm, parentLi, parentToken, depth + 1, stack);
    stack.pop();
  }

  function emit(e, m, parentLi, parentToken, depth, stack) {
    if (!e || !e.type) return;
    if (e.isVisible === false) return;
    entityCount++;

    const rawLayer = e.layer;
    const li = rawLayer && rawLayer !== '0' ? layerFor(rawLayer) : parentLi != null ? parentLi : layerFor(rawLayer || '0');
    const layerToken = layers[li].token;
    const token = tokenOf(e, layerToken, parentToken);
    const ext = e.extrusionDirection;
    const mirror = ext && Math.abs(ext.z + 1) < 1e-6 && e.type !== 'INSERT';

    let mm = m;
    if (mirror) mm = mul(m, [-1, 0, 0, 1, 0, 0]);

    switch (e.type) {
      case 'LINE':
        line(mm, e.startPoint.x, e.startPoint.y, e.endPoint.x, e.endPoint.y, li, token);
        break;
      case 'LWPOLYLINE': {
        const closed = !!(e.flag & 0x200);
        polyline(mm, e.vertices ?? [], closed, li, token);
        break;
      }
      case 'POLYLINE2D':
      case 'POLYLINE3D': {
        const closed = !!(e.flag & 1);
        polyline(mm, e.vertices ?? [], closed, li, token);
        break;
      }
      case 'CIRCLE':
        circle(mm, e.center.x, e.center.y, e.radius, li, token);
        break;
      case 'ARC':
        arc(mm, e.center.x, e.center.y, e.radius, e.startAngle, e.endAngle, li, token);
        break;
      case 'ELLIPSE':
        ellipse(mm, e.center.x, e.center.y, e.majorAxisEndPoint.x, e.majorAxisEndPoint.y, e.axisRatio, e.startAngle, e.endAngle, li, token);
        break;
      case 'SPLINE':
        spline(mm, e.controlPoints, e.knots, e.degree, e.weights, li, token);
        break;
      case 'INSERT': {
        const t = [
          Math.cos(e.rotation || 0) * (e.xScale || 1),
          Math.sin(e.rotation || 0) * (e.xScale || 1),
          -Math.sin(e.rotation || 0) * (e.yScale || 1),
          Math.cos(e.rotation || 0) * (e.yScale || 1),
          e.insertionPoint.x,
          e.insertionPoint.y,
        ];
        const cols = Math.max(1, e.columnCount || 1);
        const rows = Math.max(1, e.rowCount || 1);
        for (let r = 0; r < rows; r++) {
          for (let c = 0; c < cols; c++) {
            const off = [1, 0, 0, 1, c * (e.columnSpacing || 0), r * (e.rowSpacing || 0)];
            drawBlock(e.name, mul(m, mul(t, off)), li, token, depth, stack);
          }
        }
        // 블록에 붙은 속성(ATTRIB)은 WCS 좌표를 그대로 쓴다.
        for (const a of e.attribs ?? []) {
          if (!a || !a.text || (a.flags & 1)) continue;
          const t2 = a.text;
          addText({
            li,
            token: tokenOf(a, layerToken, token),
            x: t2.startPoint.x,
            y: t2.startPoint.y,
            h: t2.textHeight || 2.5,
            rot: t2.rotation || 0,
            lines: [t2.text ?? ''],
            ha: t2.halign === 1 ? 'center' : t2.halign === 2 ? 'right' : 'left',
            va: t2.valign === 3 ? 'top' : t2.valign === 2 ? 'middle' : t2.valign === 1 ? 'bottom' : 'alphabetic',
            maxW: 0,
          });
        }
        break;
      }
      case 'DIMENSION':
        // 치수는 익명 블록(*D1 등) 안에 실제 선과 글자가 들어 있고 좌표는 WCS다.
        if (e.name) drawBlock(e.name, m, li, token, depth, stack);
        break;
      case 'TEXT': {
        const halign = e.halign || 0;
        const valign = e.valign || 0;
        const useEnd = halign !== 0 && e.endPoint && (e.endPoint.x !== 0 || e.endPoint.y !== 0);
        const p = useEnd ? e.endPoint : e.startPoint;
        addText({
          li,
          token,
          x: p.x,
          y: p.y,
          h: e.textHeight || 2.5,
          rot: e.rotation || 0,
          lines: [e.text ?? ''],
          ha: halign === 1 || halign === 4 ? 'center' : halign === 2 ? 'right' : 'left',
          va: valign === 3 ? 'top' : valign === 2 ? 'middle' : valign === 1 ? 'bottom' : 'alphabetic',
          maxW: 0,
        });
        break;
      }
      case 'MTEXT': {
        const ap = e.attachmentPoint || 1;
        const ha = ap % 3 === 1 ? 'left' : ap % 3 === 2 ? 'center' : 'right';
        const va = ap <= 3 ? 'top' : ap <= 6 ? 'middle' : 'bottom';
        const rot = e.rotation != null ? e.rotation : e.direction ? Math.atan2(e.direction.y, e.direction.x) : 0;
        addText({
          li,
          token,
          x: e.insertionPoint.x,
          y: e.insertionPoint.y,
          h: e.textHeight || 2.5,
          rot,
          lines: cleanMText(e.text),
          ha,
          va,
          maxW: e.rectWidth || 0,
        });
        break;
      }
      case 'HATCH': {
        const polys = boundaryPolygons(e.boundaryPaths);
        if (!polys.length) break;
        const solid = e.solidFill === 1 || (e.gradientFlag === 1);
        if (solid) {
          let ftoken = token;
          if (e.gradientFlag === 1 && e.gradientColors && e.gradientColors[0]) {
            const rgb = e.gradientColors[0].rgb;
            if (rgb) ftoken = hexToken(trueColorToHex(rgb));
          }
          const p = fillPath(li, ftoken);
          for (const poly of polys) {
            poly.forEach((pt, i) => {
              const q = isIdentity(mm) ? pt : tx(mm, pt[0], pt[1]);
              if (i === 0) p.moveTo(q[0], q[1]);
              else p.lineTo(q[0], q[1]);
              addPt(q[0], q[1]);
            });
            p.closePath();
          }
        } else {
          const p = strokePath(li, token);
          for (const poly of polys) {
            poly.forEach((pt, i) => {
              const q = isIdentity(mm) ? pt : tx(mm, pt[0], pt[1]);
              if (i === 0) p.moveTo(q[0], q[1]);
              else p.lineTo(q[0], q[1]);
              addPt(q[0], q[1]);
            });
            p.closePath();
          }
        }
        break;
      }
      case 'SOLID':
      case 'TRACE':
      case '3DFACE': {
        const corners = [e.corner1, e.corner2, e.corner4 || e.corner3, e.corner3].filter(Boolean);
        if (corners.length >= 3) solidFill(mm, corners, li, token);
        break;
      }
      case 'LEADER':
        if (Array.isArray(e.vertices) && e.vertices.length > 1) polyline(mm, e.vertices, false, li, token);
        else unsupported.set(e.type, (unsupported.get(e.type) ?? 0) + 1);
        break;
      case 'RAY':
      case 'XLINE':
        infinites.push({
          li,
          token,
          kind: e.type,
          x: e.firstPoint.x,
          y: e.firstPoint.y,
          dx: e.unitDirection.x,
          dy: e.unitDirection.y,
        });
        break;
      case 'POINT':
        points.push({ li, token, x: e.position.x, y: e.position.y });
        layers[li].count++;
        break;
      default:
        // 화면에 보이지 않는 정의(ATTDEF)나 뷰포트는 세지 않는다
        if (e.type !== 'ATTDEF' && e.type !== 'VIEWPORT' && e.type !== 'PROXY_ENTITY') {
          unsupported.set(e.type, (unsupported.get(e.type) ?? 0) + 1);
        }
        break;
    }
  }

  /* ---- 모델 스페이스 순회 ---- */
  const rootStack = [];
  for (const e of db.entities ?? []) emit(e, ID, null, null, 0, rootStack);

  const valid = Number.isFinite(bbox.minX) && bbox.maxX >= bbox.minX;
  const bboxFull = valid ? { ...bbox } : { minX: -1, minY: -1, maxX: 1, maxY: 1 };

  return {
    layers,
    strokes: [...strokes.values()],
    fills: [...fills.values()],
    texts,
    points,
    infinites,
    bbox: bboxFull,
    bboxFull,
    units: db.header?.INSUNITS ?? 0,
    stats: {
      entities: entityCount,
      primitives,
      unsupported: Object.fromEntries(unsupported),
    },
  };
}
