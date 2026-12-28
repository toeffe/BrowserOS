/* VibeTrisimo mid-high heuristic AI — driven via window.VibeBot
   ~30% sharper than prior mid-tier: fewer blunders, snappier play. */
(() => {
  const W = {
    holes: -0.72,
    aggHeight: -0.45,
    bumpiness: -0.18,
    lines: 0.73,
    wells: -0.12,
  };
  const ACT_MS = 42;
  const THINK_MS = 60;
  /** Occasional suboptimal pick (0–1). */
  const BLUNDER_RATE = 0.07;
  /** Soft-drop instead of hard-drop sometimes (looks human, slight delay). */
  const SOFT_DROP_RATE = 0.08;
  /** Hold when the swap is clearly better. */
  const HOLD_MARGIN = 0.40;
  const HOLD_CHANCE = 0.95;
  /** Rare off-by-one aim slip. */
  const AIM_SLIP = 0.04;
  /** Noise added to placement scores. */
  const SCORE_NOISE = 0.38;

  let enabled = false;
  let busy = false;
  let lastPieceKey = '';
  let rematchArmed = false;
  let timer = 0;
  let meta = null;

  function api() {
    return window.VibeBot || null;
  }

  function loadMeta() {
    const vb = api();
    if (!vb || typeof vb.shapes !== 'function') return null;
    meta = vb.shapes();
    return meta;
  }

  function cloneGrid(grid) {
    return grid.map(row => row.slice());
  }

  function rotateCW(m) {
    const n = m.length;
    const out = Array.from({ length: n }, () => Array(n).fill(0));
    for (let r = 0; r < n; r++) for (let c = 0; c < n; c++) out[c][n - 1 - r] = m[r][c];
    return out;
  }

  function matrixFor(type, rot) {
    if (!meta) loadMeta();
    let m = meta.shapes[type].m.map(r => r.slice());
    const turns = ((rot % 4) + 4) % 4;
    for (let i = 0; i < turns; i++) m = rotateCW(m);
    return m;
  }

  function hits(grid, m, px, py, cols, rows) {
    for (let r = 0; r < m.length; r++) {
      for (let c = 0; c < m.length; c++) {
        if (!m[r][c]) continue;
        const x = px + c;
        const y = py + r;
        if (x < 0 || x >= cols || y >= rows) return true;
        if (y >= 0 && grid[y][x]) return true;
      }
    }
    return false;
  }

  function dropY(grid, m, x, startY, cols, rows) {
    let y = startY;
    while (!hits(grid, m, x, y + 1, cols, rows)) y++;
    return y;
  }

  function place(grid, m, x, y, type) {
    const g = cloneGrid(grid);
    for (let r = 0; r < m.length; r++) {
      for (let c = 0; c < m.length; c++) {
        if (!m[r][c]) continue;
        const gx = x + c;
        const gy = y + r;
        if (gy >= 0 && gy < g.length && gx >= 0 && gx < g[0].length) g[gy][gx] = type;
      }
    }
    return g;
  }

  function clearFull(grid) {
    const cols = grid[0].length;
    const kept = grid.filter(row => row.some(cell => !cell));
    const cleared = grid.length - kept.length;
    while (kept.length < grid.length) kept.unshift(Array(cols).fill(null));
    return { grid: kept, cleared };
  }

  function colHeights(grid) {
    const cols = grid[0].length;
    const rows = grid.length;
    const h = Array(cols).fill(0);
    for (let c = 0; c < cols; c++) {
      for (let r = 0; r < rows; r++) {
        if (grid[r][c]) {
          h[c] = rows - r;
          break;
        }
      }
    }
    return h;
  }

  function countHoles(grid) {
    const cols = grid[0].length;
    const rows = grid.length;
    let holes = 0;
    for (let c = 0; c < cols; c++) {
      let block = false;
      for (let r = 0; r < rows; r++) {
        if (grid[r][c]) block = true;
        else if (block) holes++;
      }
    }
    return holes;
  }

  function wellPenalty(heights) {
    let pen = 0;
    for (let c = 0; c < heights.length; c++) {
      const left = c === 0 ? 99 : heights[c - 1];
      const right = c === heights.length - 1 ? 99 : heights[c + 1];
      const depth = Math.min(left, right) - heights[c];
      if (depth > 1) pen += depth * depth;
    }
    return pen;
  }

  function evalGrid(grid, cleared) {
    const heights = colHeights(grid);
    const agg = heights.reduce((a, b) => a + b, 0);
    let bump = 0;
    for (let i = 0; i < heights.length - 1; i++) bump += Math.abs(heights[i] - heights[i + 1]);
    // Light noise so near-ties aren't always the engineered pick.
    const noise = (Math.random() - 0.5) * SCORE_NOISE;
    return (
      W.aggHeight * agg +
      W.holes * countHoles(grid) +
      W.bumpiness * bump +
      W.lines * cleared +
      W.wells * wellPenalty(heights) +
      noise
    );
  }

  function rankPlacements(grid, type, spawnY) {
    if (!meta) loadMeta();
    const cols = meta.cols;
    const rows = meta.rows;
    const list = [];
    const maxRot = type === 'O' ? 1 : 4;
    for (let rot = 0; rot < maxRot; rot++) {
      const m = matrixFor(type, rot);
      let minC = m.length;
      let maxC = 0;
      for (let r = 0; r < m.length; r++) {
        for (let c = 0; c < m.length; c++) {
          if (!m[r][c]) continue;
          if (c < minC) minC = c;
          if (c > maxC) maxC = c;
        }
      }
      for (let x = -minC; x <= cols - 1 - maxC; x++) {
        if (hits(grid, m, x, spawnY, cols, rows)) continue;
        const y = dropY(grid, m, x, spawnY, cols, rows);
        let visible = false;
        for (let r = 0; r < m.length; r++) {
          for (let c = 0; c < m.length; c++) {
            if (m[r][c] && y + r >= 0) visible = true;
          }
        }
        if (!visible) continue;
        const placed = place(grid, m, x, y, type);
        const { grid: after, cleared } = clearFull(placed);
        const score = evalGrid(after, cleared);
        list.push({ score, rot, x, y, cleared });
      }
    }
    list.sort((a, b) => b.score - a.score);
    return list;
  }

  function pickPlacement(grid, type, spawnY) {
    const list = rankPlacements(grid, type, spawnY);
    if (!list.length) return null;
    // Rare mid-pack blunder.
    if (Math.random() < BLUNDER_RATE && list.length > 2) {
      const lo = 1;
      const hi = Math.min(list.length - 1, 3);
      return list[lo + ((Math.random() * (hi - lo + 1)) | 0)];
    }
    // Usually best; sometimes 2nd-best.
    const top = list.slice(0, Math.min(2, list.length));
    return Math.random() < 0.85 ? top[0] : (top[1] || top[0]);
  }

  function stackHeight(grid) {
    return Math.max(...colHeights(grid));
  }

  function maybeUseRelic(obs) {
    const vb = api();
    if (!vb || !obs.powerUp) return;
    const kind = obs.powerUp;
    const height = stackHeight(obs.grid);
    if (kind === 'shield' && (obs.gQueue >= 2 || height >= 13)) {
      vb.act('power');
      return;
    }
    if (kind === 'quake' && height >= 14) {
      vb.act('power');
      return;
    }
    if ((kind === 'torch' || kind === 'curse') && obs.opponents && obs.opponents.length) {
      const threat = obs.opponents.some(o => !o.over && (o.lines | 0) >= (obs.lines | 0));
      if (threat || height >= 11) vb.act('power');
    }
  }

  function sleep(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
  }

  async function executeMove(targetRot, targetX) {
    const vb = api();
    if (!vb) return;
    // Rare off-by-one aim.
    if (Math.random() < AIM_SLIP) {
      targetX += Math.random() < 0.5 ? -1 : 1;
    }
    for (let i = 0; i < 4; i++) {
      const obs = vb.getObservation();
      if (!obs || !obs.playing || !obs.piece) return;
      const cur = ((obs.piece.r % 4) + 4) % 4;
      if (cur === targetRot) break;
      vb.act('rot');
      await sleep(ACT_MS);
    }
    for (let i = 0; i < 14; i++) {
      const obs = vb.getObservation();
      if (!obs || !obs.playing || !obs.piece) return;
      const dx = targetX - obs.piece.x;
      if (dx === 0) break;
      vb.act(dx < 0 ? 'left' : 'right');
      await sleep(ACT_MS);
    }
    const obs = vb.getObservation();
    if (!obs || !obs.playing || !obs.piece) return;
    if (Math.random() < SOFT_DROP_RATE) {
      for (let i = 0; i < 8; i++) {
        vb.act('soft');
        await sleep(ACT_MS);
        const o2 = vb.getObservation();
        if (!o2 || !o2.playing || !o2.piece) return;
      }
      vb.act('hard');
    } else {
      vb.act('hard');
    }
  }

  async function thinkAndPlay() {
    const vb = api();
    if (!vb || !enabled || busy) return;
    const obs = vb.getObservation();
    if (!obs || !obs.playing || !obs.piece || obs.clearAnim || obs.over) return;

    const key = `${obs.piece.type}:${obs.piece.x}:${obs.piece.y}:${obs.piece.r}:${obs.lines}:${obs.hold || ''}`;
    if (key === lastPieceKey) return;

    busy = true;
    try {
      maybeUseRelic(obs);
      if (!meta) loadMeta();
      const spawnY = Math.min(obs.piece.y, 0);
      const cur = pickPlacement(obs.grid, obs.piece.type, spawnY);
      if (obs.canHold && Math.random() < HOLD_CHANCE) {
        const holdType = obs.hold || (obs.queue && obs.queue[0]);
        if (holdType) {
          const holdBest = pickPlacement(obs.grid, holdType, spawnY);
          if (holdBest && (!cur || holdBest.score > cur.score + HOLD_MARGIN)) {
            vb.act('hold');
            lastPieceKey = '';
            await sleep(THINK_MS);
            return;
          }
        }
      }
      if (!cur) {
        vb.act('hard');
        lastPieceKey = key;
        return;
      }
      lastPieceKey = key;
      await executeMove(cur.rot, cur.x);
    } finally {
      busy = false;
    }
  }

  /** If anyone else hits Play again, Chippy rematches too. */
  function maybeAutoRematch() {
    const vb = api();
    if (!vb || !enabled || typeof vb.getStatus !== 'function') return;
    let st;
    try {
      st = vb.getStatus();
    } catch (_) {
      return;
    }
    if (!st || st.phase !== 'post') {
      rematchArmed = false;
      return;
    }
    if (st.ready) return;
    const roster = st.roster || [];
    const othersReady = roster.some(p => p && p.id !== st.myId && p.ready);
    if (!othersReady) return;
    if (rematchArmed) return;
    rematchArmed = true;
    try {
      vb.rematch();
      if (typeof vb.setAutoPlay === 'function') vb.setAutoPlay(true);
    } catch (_) {
      rematchArmed = false;
    }
  }

  function tick() {
    if (!enabled) return;
    maybeAutoRematch();
    thinkAndPlay().catch(() => {});
  }

  function setEnabled(on) {
    enabled = !!on;
    lastPieceKey = '';
    rematchArmed = false;
    if (enabled) {
      loadMeta();
      if (!timer) timer = window.setInterval(tick, THINK_MS);
      tick();
    } else if (timer) {
      clearInterval(timer);
      timer = 0;
    }
  }

  window.VibeHeuristic = {
    setEnabled,
    isEnabled: () => enabled,
    weights: W,
  };

  const vb = api();
  if (vb && typeof vb.isAutoPlay === 'function' && vb.isAutoPlay()) setEnabled(true);
  if (vb && typeof vb.subscribe === 'function') {
    vb.subscribe(ev => {
      if (ev && ev.type === 'autoPlay') setEnabled(!!ev.on);
      if (ev && (ev.type === 'begin' || ev.type === 'clear')) lastPieceKey = '';
      if (ev && (ev.type === 'over' || ev.type === 'win' || ev.type === 'rematch')) {
        rematchArmed = false;
      }
    });
  }
})();
