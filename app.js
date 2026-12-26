(function(){
  'use strict';
  const $ = id => document.getElementById(id);

  const fileInput = $('fileInput'), dropZone = $('dropZone'), fileName = $('fileName'), fileError = $('fileError');
  const widthInput = $('widthInput'), heightInput = $('heightInput'), unitSelect = $('unitSelect');
  const stretchToggle = $('stretchToggle'), dpiSelect = $('dpiSelect');
  const marginSize = $('marginSize'), bgType = $('bgType'), marginColor = $('marginColor');
  const cornerToggle = $('cornerToggle'), markStyle = $('markStyle'), lineDash = $('lineDash');
  const cornerColor = $('cornerColor'), thicknessRange = $('thicknessRange');
  const grommetToggle = $('grommetToggle'), grommetSpacing = $('grommetSpacing'), grommetSize = $('grommetSize');
  const grommetColor = $('grommetColor'), holeMode = $('holeMode'), holeCount = $('holeCount'), guideToggle = $('guideToggle');
  const warnBox = $('warnBox'), downloadBtn = $('downloadBtn'), prog = $('prog');
  const pageWrap = $('pageWrap'), pageInput = $('pageInput');
  const canvas = $('previewCanvas'), ctx = canvas.getContext('2d'), wrap = $('canvasWrap'), emptyState = $('emptyState');

  // Every control whose value is remembered between visits
  const SETTINGS = [widthInput, heightInput, unitSelect, stretchToggle, dpiSelect, marginSize, bgType, marginColor,
    cornerToggle, markStyle, lineDash, cornerColor, thicknessRange,
    grommetToggle, grommetSpacing, grommetSize, grommetColor, holeMode, holeCount, guideToggle];
  const STORE = 'novare-tarp-settings';
  const PRESETS = [[2,3],[3,4],[3,5],[4,6],[4,8],[5,8],[6,8],[8,10]];   // feet

  let img = null;        // {el, naturalWidth, naturalHeight}; el is an <img> or, for PDF pages, a canvas
  let proxy = null;      // small copy of the image, used only for the preview
  let exporting = false, cancelled = false;
  let originalFileName = 'tarpaulin-print';

  const PREVIEW_SIDE = 1600, MAX_SIDE = 300000;
  const IS_MOBILE = /Mobi|Android|iPhone|iPad/i.test(navigator.userAgent);
  const FAST_MAX_SIDE = 16384, FAST_MAX_PIXELS = IS_MOBILE ? 48e6 : 180e6;
  const TILE_MAX_W = 16384, TILE_PIXEL_BUDGET = 8e6;

  /* ---------- Print engine ---------- */

  function inchesFrom(value, unit, dpi){
    value = parseFloat(value) || 0;
    if(unit === 'in') return value;
    if(unit === 'cm') return value / 2.54;
    if(unit === 'ft') return value * 12;
    if(unit === 'm') return value / 0.0254;
    if(unit === 'px') return value / dpi;
    return value;
  }

  const BG_HINTS = {
    white: 'White margin, matches a standard print border.',
    black: 'Black margin — useful when the tarpaulin material itself is dark or for edge-blending.',
    custom: 'Pick any solid margin color.',
    transparent: 'No fill in the margin (and no fill behind the image if it has its own transparency). The PNG export keeps the alpha channel so MTOP/RIP software can position the artwork precisely.'
  };

  const MARK_STYLE_HINTS = {
    topbottom: 'A cutting line along the top and bottom edges only.',
    leftright: 'A cutting line along the left and right edges only.',
    corners: 'Short L-shaped marks at each corner of the final canvas (the outer edge, including the margin) — enough to line up a ruler or cutter.',
    outline: 'A single continuous line runs along all 4 outer edges of the final canvas — trace it with scissors to cut the finished print to its final size.',
    both: 'Corner marks plus a full outline along the outer edge — the most visible option for cutting by hand.'
  };

  // Halve big images step by step so downscaling stays sharp
  function shrink(src, w, h){
    if(w <= 0 || h <= 0) return src;
    let cur = src, cw = src.naturalWidth || src.width, ch = src.naturalHeight || src.height;
    while(cw / 2 >= w && ch / 2 >= h){
      cw = Math.round(cw / 2); ch = Math.round(ch / 2);
      const c = document.createElement('canvas');
      c.width = cw; c.height = ch;
      const cx = c.getContext('2d');
      cx.imageSmoothingQuality = 'high';
      cx.drawImage(cur, 0, 0, cw, ch);
      cur = c;
    }
    return cur;
  }

  function crc32(bytes){
    let table = crc32.t;
    if(!table){
      table = crc32.t = new Uint32Array(256);
      for(let n = 0; n < 256; n++){
        let c = n;
        for(let k = 0; k < 8; k++) c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1);
        table[n] = c >>> 0;
      }
    }
    let crc = 0xFFFFFFFF;
    for(let i = 0; i < bytes.length; i++) crc = table[(crc ^ bytes[i]) & 0xFF] ^ (crc >>> 8);
    return (crc ^ 0xFFFFFFFF) >>> 0;
  }

  function computeGeometry(){
    const unit = unitSelect.value;
    let dpi = parseInt(dpiSelect.value, 10);
    if(dpiSelect.value === 'auto'){
      dpi = 150;
      if(img && unit !== 'px'){
        const w0 = inchesFrom(widthInput.value, unit, 150);
        const h0 = inchesFrom(heightInput.value, unit, 150);
        if(w0 > 0 && h0 > 0){
          dpi = Math.round(Math.max(img.naturalWidth / w0, img.naturalHeight / h0));
          dpi = Math.min(600, Math.max(72, dpi));
        }
      }
    }
    const wIn = inchesFrom(widthInput.value, unit, dpi);
    const hIn = inchesFrom(heightInput.value, unit, dpi);

    const imgWpx = Math.max(1, Math.round(wIn * dpi));
    const imgHpx = Math.max(1, Math.round(hIn * dpi));
    const marginIn = isNaN(parseFloat(marginSize.value)) ? 1 : parseFloat(marginSize.value);
    const marginPx = Math.round(marginIn * dpi);
    const canvasW = imgWpx + marginPx * 2;
    const canvasH = imgHpx + marginPx * 2;
    const thicknessPx = Math.max(0.1, (parseFloat(thicknessRange.value) || 0.4) * (dpi / 72));
    const markLenPx = Math.round(0.25 * dpi);

    return {dpi, imgWpx, imgHpx, marginPx, marginIn, canvasW, canvasH, thicknessPx, markLenPx, wIn, hIn};
  }

  function drawGrommet(ctx, cx, cy, radiusPx, ringThicknessPx, color){
    ctx.beginPath();
    ctx.arc(cx, cy, radiusPx, 0, Math.PI * 2);
    ctx.lineWidth = ringThicknessPx;
    ctx.strokeStyle = color;
    ctx.stroke();
  }

  function computeGrommets(geo){
    const spacingIn = Math.max(1, parseFloat(grommetSpacing.value) || 24);
    const sizeIn = Math.max(0.1, parseFloat(grommetSize.value) || 0.30);
    const color = grommetColor.value;
    const spacingPx = spacingIn * geo.dpi;
    const diaPx = sizeIn * geo.dpi;
    const radiusPx = diaPx / 2;
    const ringPx = Math.max(1, diaPx * 0.14);
    const inset = Math.max(geo.marginPx / 2, radiusPx + ringPx); // centered in the margin; kept fully on the canvas when margin is 0
    const cw = geo.canvasW, ch = geo.canvasH;

    // how many holes go between the corners on each edge: top, right, bottom, left
    const mode = holeMode.value;
    const extra = [0, 0, 0, 0], lens = [cw, ch, cw, ch];
    const total = mode === 'custom' ? Math.min(200, Math.max(4, parseInt(holeCount.value, 10) || 4)) : 4;
    for(let left = total - 4; left > 0; left--){
      let best = 0;    // add to the edge with the widest gap
      for(let e = 1; e < 4; e++) if(lens[e] / (extra[e] + 1) > lens[best] / (extra[best] + 1)) best = e;
      extra[best]++;
    }
    let edge = 0;
    const points = [
      [inset, inset], [cw - inset, inset],
      [cw - inset, ch - inset], [inset, ch - inset]
    ];

    function placeAlongEdge(x1, y1, x2, y2){
      const len = Math.hypot(x2 - x1, y2 - y1);
      const e = edge++;
      const n = mode === 'auto' ? Math.max(1, Math.round(len / spacingPx)) : extra[e] + 1;
      const step = len / n;
      const ux = (x2 - x1) / len, uy = (y2 - y1) / len;
      for(let i = 1; i < n; i++) points.push([x1 + ux * step * i, y1 + uy * step * i]);
    }

    placeAlongEdge(inset, inset, cw - inset, inset);           // top
    placeAlongEdge(cw - inset, inset, cw - inset, ch - inset); // right
    placeAlongEdge(cw - inset, ch - inset, inset, ch - inset); // bottom
    placeAlongEdge(inset, ch - inset, inset, inset);           // left

    return {points, radiusPx, ringPx, color};
  }

  function drawGrommets(ctx, g, clip){
    const r = g.radiusPx + g.ringPx + 1;
    for(let i = 0; i < g.points.length; i++){
      const [cx, cy] = g.points[i];
      if(clip && (cx + r < clip.x || cx - r > clip.x + clip.w || cy + r < clip.y || cy - r > clip.y + clip.h)) continue;
      drawGrommet(ctx, cx, cy, g.radiusPx, g.ringPx, g.color);
    }
    return g.points.length;
  }

  function drawCornerMark(ctx, cx, cy, dirX, dirY, len, thickness, color){
    // dirX/dirY: -1 or 1, pointing OUTWARD from the image area into the margin
    ctx.strokeStyle = color;
    ctx.lineWidth = thickness;
    ctx.lineCap = 'butt';
    ctx.beginPath();
    ctx.moveTo(cx, cy);
    ctx.lineTo(cx + dirX * len, cy);
    ctx.moveTo(cx, cy);
    ctx.lineTo(cx, cy + dirY * len);
    ctx.stroke();
  }

  function imageRect(geo){
    if(stretchToggle.checked) return [geo.marginPx, geo.marginPx, geo.imgWpx, geo.imgHpx];
    const k = Math.min(geo.imgWpx / img.naturalWidth, geo.imgHpx / img.naturalHeight);
    const w = img.naturalWidth * k, h = img.naturalHeight * k;
    return [geo.marginPx + (geo.imgWpx - w) / 2, geo.marginPx + (geo.imgHpx - h) / 2, w, h];
  }

  function preparePaint(geo){
    return {
      rect: imageRect(geo),
      grommets: grommetToggle.checked ? computeGrommets(geo) : null
    };
  }

  // Draws the full print in real pixel coordinates, or only the slice intersecting `clip`
  function paint(ctx, geo, src, pre, clip){
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    const state = pre || preparePaint(geo);

    // Background / margin fill
    const type = bgType.value;
    if(type !== 'transparent'){
      ctx.fillStyle = (type === 'white') ? '#ffffff' : (type === 'black') ? '#000000' : marginColor.value;
      if(clip) ctx.fillRect(clip.x, clip.y, clip.w, clip.h);
      else ctx.fillRect(0, 0, geo.canvasW, geo.canvasH);
    }

    const [dx, dy, dw, dh] = state.rect;
    if(clip){
      // Crop drawImage to only the visible slice (plus 1px pad to prevent seams)
      const ix1 = Math.max(dx, clip.x - 1), iy1 = Math.max(dy, clip.y - 1);
      const ix2 = Math.min(dx + dw, clip.x + clip.w + 1), iy2 = Math.min(dy + dh, clip.y + clip.h + 1);
      if(ix2 > ix1 && iy2 > iy1){
        const sw = src.naturalWidth || src.width, sh = src.naturalHeight || src.height;
        const sx1 = Math.max(0, (ix1 - dx) / dw * sw), sy1 = Math.max(0, (iy1 - dy) / dh * sh);
        const sx2 = Math.min(sw, (ix2 - dx) / dw * sw), sy2 = Math.min(sh, (iy2 - dy) / dh * sh);
        if(sx2 > sx1 && sy2 > sy1){
          ctx.drawImage(src, sx1, sy1, sx2 - sx1, sy2 - sy1, ix1, iy1, ix2 - ix1, iy2 - iy1);
        }
      }
    } else {
      ctx.drawImage(src, dx, dy, dw, dh);
    }

    // Corner marks / cutting outline — at the OUTER edge of the full canvas (image + margin)
    if(cornerToggle.checked){
      const L = geo.markLenPx;
      const T = geo.thicknessPx;
      const cw = geo.canvasW, ch = geo.canvasH;
      const edgePad = T + 2;
      const touchesEdge = !clip ||
        clip.x <= edgePad || clip.y <= edgePad ||
        clip.x + clip.w >= cw - edgePad || clip.y + clip.h >= ch - edgePad;
      if(touchesEdge){
        const col = cornerColor.value;
        const style = markStyle.value;
        const dashOn = (lineDash.value === 'dashed');
        const dashLen = Math.max(2, Math.round(0.12 * geo.dpi));
        const gapLen = Math.max(2, Math.round(0.08 * geo.dpi));

        if(style === 'outline' || style === 'both'){
          ctx.strokeStyle = col;
          ctx.lineWidth = T;
          ctx.setLineDash(dashOn ? [dashLen, gapLen] : []);
          ctx.strokeRect(T/2, T/2, cw - T, ch - T);
        }
        if(style === 'topbottom' || style === 'leftright'){
          ctx.strokeStyle = col;
          ctx.lineWidth = T;
          ctx.setLineDash(dashOn ? [dashLen, gapLen] : []);
          ctx.beginPath();
          if(style === 'topbottom'){
            ctx.moveTo(0, T/2); ctx.lineTo(cw, T/2);
            ctx.moveTo(0, ch - T/2); ctx.lineTo(cw, ch - T/2);
          } else {
            ctx.moveTo(T/2, 0); ctx.lineTo(T/2, ch);
            ctx.moveTo(cw - T/2, 0); ctx.lineTo(cw - T/2, ch);
          }
          ctx.stroke();
        }
        if(style === 'corners' || style === 'both'){
          ctx.setLineDash(dashOn ? [dashLen, gapLen] : []);
          // corner marks point inward from each outer corner of the canvas
          drawCornerMark(ctx, 0, 0, 1, 1, L, T, col);
          drawCornerMark(ctx, cw, 0, -1, 1, L, T, col);
          drawCornerMark(ctx, 0, ch, 1, -1, L, T, col);
          drawCornerMark(ctx, cw, ch, -1, -1, L, T, col);
        }
        ctx.setLineDash([]);
      }
    }

    return state.grommets ? drawGrommets(ctx, state.grommets, clip) : 0;
  }

  // Labels for the preview only. The export uses paint(), so these never print.
  function drawGuides(geo, k, grommets){
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.save();
    const W = canvas.width, H = canvas.height, m = geo.marginPx * k;
    const size = Math.max(10, Math.round(Math.max(W, H) / 48));
    ctx.font = '600 ' + size + 'px system-ui, sans-serif';
    ctx.textBaseline = 'middle';
    ctx.lineWidth = Math.max(1, size / 8);

    function label(text, tx, ty, px, py, color){
      const w = Math.min(W, ctx.measureText(text).width + size), h = size * 1.7;
      const x = Math.max(0, Math.min(W - w, tx - w / 2)), y = Math.max(0, Math.min(H - h, ty - h / 2));
      ctx.strokeStyle = ctx.fillStyle = color;
      ctx.beginPath(); ctx.moveTo(x + w / 2, y + h / 2); ctx.lineTo(px, py); ctx.stroke();
      ctx.beginPath(); ctx.arc(px, py, size / 4, 0, Math.PI * 2); ctx.fill();
      ctx.fillRect(x, y, w, h);
      ctx.fillStyle = '#fff';
      ctx.fillText(text, x + size / 2, y + h / 2, w - size);
    }

    if(geo.marginPx > 0){
      ctx.strokeStyle = '#d6006c';
      ctx.setLineDash([size / 2, size / 3]);
      ctx.strokeRect(m, m, W - 2 * m, H - 2 * m);
      ctx.setLineDash([]);
      label('Margin: ' + geo.marginIn + ' in on all sides', W / 2, H * 0.18, W / 2, m / 2, '#d6006c');
    }
    if(grommetToggle.checked){
      const dia = Math.max(0.1, parseFloat(grommetSize.value) || 0.30) * geo.dpi;
      const at = Math.max(geo.marginPx / 2, dia / 2 + Math.max(1, dia * 0.14)) * k;
      label('Grommets: ' + grommets + ' holes' + (document.getElementById('holeMode').value === 'auto' ? ', about every ' + (parseFloat(grommetSpacing.value) || 24) + ' in' : ''),
            W / 2, H * 0.5, at, at, '#8a4b00');
    }
    if(cornerToggle.checked){
      const v = markStyle.value;
      const names = {corners: 'Corner marks', outline: 'Cutting line: all 4 sides', both: 'Cutting line + corner marks',
                     topbottom: 'Cutting line: top and bottom', leftright: 'Cutting line: left and right'};
      const point = v === 'leftright' ? [1, H * 0.75] : v === 'corners' ? [1, H - 1] : [W / 2, H - 1];
      label(names[v], W / 2, H * 0.82, point[0], point[1], '#0064a8');
    }
    ctx.restore();
  }

  function pngChunk(type, data){
    const out = new Uint8Array(data.length + 12), dv = new DataView(out.buffer);
    dv.setUint32(0, data.length);
    for(let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
    out.set(data, 8);
    dv.setUint32(8 + data.length, crc32(out.subarray(4, 8 + data.length)));
    return out;
  }

  function makePhysBytes(dpi){
    const phys = new Uint8Array(9), pv = new DataView(phys.buffer);
    const ppm = Math.round(dpi / 0.0254);
    pv.setUint32(0, ppm); pv.setUint32(4, ppm); phys[8] = 1;
    return phys;
  }

  function nextFrame(){
    return new Promise(res => requestAnimationFrame(() => res()));
  }

  // Injects (or replaces) the pHYs DPI chunk right after IHDR without re-encoding
  async function injectPhys(blob, dpi){
    const head = new Uint8Array(await blob.slice(0, 41).arrayBuffer());
    if(head.length < 33 || head[0] !== 137 || head[1] !== 80 || head[2] !== 78 || head[3] !== 71) return null;
    const physChunk = pngChunk('pHYs', makePhysBytes(dpi));
    let after = 33;
    if(head.length >= 41 && head[37] === 112 && head[38] === 72 && head[39] === 89 && head[40] === 115){
      const len = new DataView(head.buffer).getUint32(33);
      after = 33 + 12 + len;
    }
    return new Blob([blob.slice(0, 33), physChunk, blob.slice(after)], {type: 'image/png'});
  }

  async function pngMatchesSize(blob, w, h){
    if(!blob || blob.size < 33) return false;
    const buf = await blob.slice(16, 24).arrayBuffer();
    if(buf.byteLength < 8) return false;
    const dv = new DataView(buf);
    return dv.getUint32(0) === w && dv.getUint32(4) === h;
  }

  // Fast path: native C++/SIMD PNG encoding off the main thread + zero-copy DPI injection
  async function exportFastPng(geo, src, pre){
    const out = document.createElement('canvas');
    out.width = geo.canvasW; out.height = geo.canvasH;
    try{
      const octx = out.getContext('2d', {alpha: bgType.value === 'transparent'});
      if(!octx) return null;
      paint(octx, geo, src, pre);
      if(cancelled) throw new DOMException('Cancelled', 'AbortError');
      downloadBtn.textContent = 'Saving PNG…';
      await nextFrame();
      const raw = await new Promise(res => out.toBlob(res, 'image/png'));
      if(cancelled) throw new DOMException('Cancelled', 'AbortError');
      if(!await pngMatchesSize(raw, geo.canvasW, geo.canvasH)) return null;
      return await injectPhys(raw, geo.dpi);
    }catch(err){
      if(err.name === 'AbortError') throw err;
      return null;
    }finally{
      out.width = out.height = 0;
    }
  }

  // Fast in-place 32-bit SWAR PNG Sub filter + row memcpy (~2x faster than byte loops)
  function filterSub(rgba, width, rows){
    const rowBytes = width * 4, stride = rowBytes + 1;
    const out = new Uint8Array(stride * rows);
    const u32 = new Uint32Array(rgba.buffer, rgba.byteOffset, rgba.byteLength >>> 2);
    for(let r = 0; r < rows; r++){
      const base = r * width;
      for(let x = width - 1; x > 0; x--){
        const a = u32[base + x], b = u32[base + x - 1];
        u32[base + x] = ((a | 0x80808080) - (b & 0x7f7f7f7f)) ^ ((a ^ ~b) & 0x80808080);
      }
      const o = r * stride;
      out[o] = 1;
      out.set(rgba.subarray(r * rowBytes, (r + 1) * rowBytes), o + 1);
    }
    return out;
  }

  // Inline Web Worker source for parallel Sub-filtering, CRC32 and zlib deflation
  const PNG_WORKER_CODE = `
    let table;
    function crc32(bytes){
      if(!table){
        table = new Uint32Array(256);
        for(let n = 0; n < 256; n++){
          let c = n;
          for(let k = 0; k < 8; k++) c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1);
          table[n] = c >>> 0;
        }
      }
      let crc = 0xFFFFFFFF;
      for(let i = 0; i < bytes.length; i++) crc = table[(crc ^ bytes[i]) & 0xFF] ^ (crc >>> 8);
      return (crc ^ 0xFFFFFFFF) >>> 0;
    }
    function chunk(type, data){
      const out = new Uint8Array(data.length + 12), dv = new DataView(out.buffer);
      dv.setUint32(0, data.length);
      for(let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
      out.set(data, 8);
      dv.setUint32(8 + data.length, crc32(out.subarray(4, 8 + data.length)));
      return out;
    }
    function filterSub(rgba, width, rows){
      const rowBytes = width * 4, stride = rowBytes + 1;
      const out = new Uint8Array(stride * rows);
      const u32 = new Uint32Array(rgba.buffer, rgba.byteOffset, rgba.byteLength >>> 2);
      for(let r = 0; r < rows; r++){
        const base = r * width;
        for(let x = width - 1; x > 0; x--){
          const a = u32[base + x], b = u32[base + x - 1];
          u32[base + x] = ((a | 0x80808080) - (b & 0x7f7f7f7f)) ^ ((a ^ ~b) & 0x80808080);
        }
        const o = r * stride;
        out[o] = 1;
        out.set(rgba.subarray(r * rowBytes, (r + 1) * rowBytes), o + 1);
      }
      return out;
    }
    let width = 0, parts = [], writer = null, drain = null, failed = false;
    let queue = Promise.resolve();
    self.onmessage = async e => {
      const m = e.data;
      try{
        if(m.type === 'init'){
          width = m.width;
          parts = [new Uint8Array([137,80,78,71,13,10,26,10]), chunk('IHDR', m.ihdr), chunk('pHYs', m.phys)];
          const zip = new CompressionStream('deflate');
          writer = zip.writable.getWriter();
          const reader = zip.readable.getReader();
          drain = (async () => {
            for(;;){
              const {value, done} = await reader.read();
              if(done) break;
              parts.push(chunk('IDAT', value));
            }
          })();
          drain.catch(err => { failed = true; writer.abort(err).catch(() => {}); });
        } else if(m.type === 'strip'){
          const rgba = new Uint8Array(m.buffer);
          const rows = m.rows;
          queue = queue.then(async () => {
            if(failed) return;
            try{
              await writer.write(filterSub(rgba, width, rows));
              self.postMessage({type: 'ack'});
            }catch(err){
              failed = true;
              parts = [];
              self.postMessage({type: 'error', message: err && err.message || String(err)});
            }
          });
        } else if(m.type === 'end'){
          await queue;
          if(failed) return;
          await writer.close();
          await drain;
          parts.push(chunk('IEND', new Uint8Array(0)));
          self.postMessage({type: 'done', blob: new Blob(parts, {type: 'image/png'})});
          parts = [];
        } else if(m.type === 'cancel'){
          failed = true;
          if(writer) writer.abort().catch(() => {});
          parts = [];
        }
      }catch(err){
        failed = true;
        parts = [];
        self.postMessage({type: 'error', message: err && err.message || String(err)});
      }
    };
  `;

  function startPngWorker(){
    if(typeof Worker === 'undefined') return null;
    let url = '';
    try{
      url = URL.createObjectURL(new Blob([PNG_WORKER_CODE], {type: 'application/javascript'}));
      const worker = new Worker(url);
      let inFlight = 0, ackWaiters = [], failed = null, doneRes, doneRej;
      const done = new Promise((res, rej) => { doneRes = res; doneRej = rej; });
      const fail = err => {
        if(!failed) failed = err;
        doneRej(err);
        while(ackWaiters.length) ackWaiters.shift()();
      };
      worker.onmessage = e => {
        const m = e.data;
        if(m.type === 'ack'){
          inFlight--;
          if(ackWaiters.length) ackWaiters.shift()();
        } else if(m.type === 'done'){
          doneRes(m.blob);
        } else if(m.type === 'error'){
          fail(new Error(m.message));
        }
      };
      worker.onerror = e => fail(new Error(e.message || 'Encoder worker failed'));
      return {
        init(width, ihdr, phys){ worker.postMessage({type: 'init', width, ihdr, phys}); },
        async sendStrip(buffer, rows){
          if(failed) throw failed;
          while(inFlight >= 2 && !failed) await new Promise(r => ackWaiters.push(r));
          if(failed) throw failed;
          inFlight++;
          worker.postMessage({type: 'strip', buffer, rows}, [buffer]);
        },
        finish(){ worker.postMessage({type: 'end'}); return done; },
        cancel(){ try{ worker.postMessage({type: 'cancel'}); }catch(e){} },
        dispose(){ worker.terminate(); URL.revokeObjectURL(url); }
      };
    }catch(e){
      if(url) URL.revokeObjectURL(url);
      return null;
    }
  }

  // Fallback for very large prints that exceed single-canvas limits (uses worker when available)
  async function exportTiledPng(geo, src, pre){
    if(!window.CompressionStream) throw new Error('Please update your browser to export prints this large.');
    const W = geo.canvasW, H = geo.canvasH;
    const head = new Uint8Array(13), hv = new DataView(head.buffer);
    hv.setUint32(0, W); hv.setUint32(4, H); head[8] = 8; head[9] = 6;
    const phys = makePhysBytes(geo.dpi);

    const tileW = Math.min(TILE_MAX_W, W);
    const tileH = Math.max(64, Math.min(1024, Math.floor(TILE_PIXEL_BUDGET / tileW)));
    const tile = document.createElement('canvas');
    tile.width = tileW; tile.height = tileH;
    const t = tile.getContext('2d', {willReadFrequently: true});

    const enc = startPngWorker();
    let parts = null, writer = null, drain = null;
    if(enc){
      enc.init(W, head, phys);
    } else {
      parts = [new Uint8Array([137,80,78,71,13,10,26,10]), pngChunk('IHDR', head), pngChunk('pHYs', phys)];
      const zip = new CompressionStream('deflate');
      writer = zip.writable.getWriter();
      const reader = zip.readable.getReader();
      drain = (async () => {
        for(;;){
          const {value, done} = await reader.read();
          if(done) break;
          parts.push(pngChunk('IDAT', value));
        }
      })();
      drain.catch(e => writer.abort(e).catch(() => {}));
    }

    let lastYield = performance.now();
    try{
      for(let y = 0; y < H; y += tileH){
        if(cancelled) throw new DOMException('Cancelled', 'AbortError');
        const rows = Math.min(tileH, H - y);
        let rgba;
        if(tileW === W){
          t.setTransform(1, 0, 0, 1, 0, 0);
          t.clearRect(0, 0, tileW, rows);
          t.setTransform(1, 0, 0, 1, 0, -y);
          paint(t, geo, src, pre, {x: 0, y, w: W, h: rows});
          rgba = t.getImageData(0, 0, W, rows).data;
          rgba = new Uint8Array(rgba.buffer, rgba.byteOffset, rgba.byteLength);
        } else {
          rgba = new Uint8Array(W * rows * 4);
          for(let x = 0; x < W; x += tileW){
            const w = Math.min(tileW, W - x);
            t.setTransform(1, 0, 0, 1, 0, 0);
            t.clearRect(0, 0, tileW, rows);
            t.setTransform(1, 0, 0, 1, -x, -y);
            paint(t, geo, src, pre, {x, y, w, h: rows});
            const px = t.getImageData(0, 0, w, rows).data;
            for(let r = 0; r < rows; r++){
              rgba.set(px.subarray(r * w * 4, (r + 1) * w * 4), (r * W + x) * 4);
            }
          }
        }
        if(enc){
          // Transfer ownership of the strip buffer to the worker (zero copy when full-width)
          const transferable = (rgba.byteOffset === 0 && rgba.byteLength === rgba.buffer.byteLength)
            ? rgba.buffer : rgba.slice().buffer;
          await enc.sendStrip(transferable, rows);
        } else {
          await writer.write(filterSub(rgba, W, rows));
        }
        onProgress((y + rows) / H);
        if(performance.now() - lastYield > 16){
          await nextFrame();
          lastYield = performance.now();
        }
      }
      if(enc) return await enc.finish();
      await writer.close();
      await drain;
      parts.push(pngChunk('IEND', new Uint8Array(0)));
      return new Blob(parts, {type: 'image/png'});
    }catch(err){
      if(enc) enc.cancel();
      else if(writer) writer.abort().catch(() => {});
      throw err;
    }finally{
      if(enc) enc.dispose();
      tile.width = tile.height = 0;
    }
  }

  /* ---------- Price ---------- */

  // 17 pesos per sq ft; bigger than 6x7 ft (42 sq ft) is 20 pesos per sq ft
  function showPrice(geo, valid){
    const box = $('priceBox');
    const area = valid ? Math.round(geo.wIn * geo.hIn / 144 * 100) / 100 : 0;
    box.hidden = !(area > 0);
    if(box.hidden) return;
    const rate = area > 42 ? 20 : 17;
    box.innerHTML = '<b>₱' + (area * rate).toLocaleString('en-PH', {minimumFractionDigits: 2, maximumFractionDigits: 2}) +
      '</b><br><small>' + area + ' sq ft × ₱' + rate + '</small>';
  }

  /* ---------- Screen updates ---------- */

  const trim = n => String(+n.toFixed(2));

  // Lengths in the unit the user is working in (inches when working in pixels)
  function sizeText(wIn, hIn){
    const u = unitSelect.value === 'px' ? 'in' : unitSelect.value;
    const per = inchesFrom(1, u, 1);
    return trim(wIn / per) + ' × ' + trim(hIn / per) + ' ' + u;
  }

  function updateControls(geo, valid){
    thicknessVal.textContent = parseFloat(thicknessRange.value).toFixed(1) + ' pt';
    $('markStyleHint').textContent = MARK_STYLE_HINTS[markStyle.value] || '';
    $('bgHint').textContent = BG_HINTS[bgType.value] || '';
    $('customColorWrap').hidden = bgType.value !== 'custom';
    $('markOptions').hidden = !cornerToggle.checked;
    $('grommetOptions').hidden = !grommetToggle.checked;
    $('holeCountWrap').hidden = holeMode.value !== 'custom';
    $('spacingWrap').hidden = holeMode.value !== 'auto';
    [widthInput, heightInput].forEach(el => el.setAttribute('aria-invalid', !(parseFloat(el.value) > 0)));
    [...$('presets').children].forEach((b, i) => {
      const [w, h] = PRESETS[i];
      b.setAttribute('aria-pressed', valid && Math.abs(geo.wIn - w * 12) < 0.02 && Math.abs(geo.hIn - h * 12) < 0.02);
    });

    $('removeBtn').hidden = !img;
    $('dropText').hidden = !!img && !!fileName.textContent;
    let mismatch = false;
    if(img && valid){
      const ratio = (img.naturalWidth / img.naturalHeight) / (geo.wIn / geo.hIn);
      mismatch = Math.abs(ratio - 1) > 0.01;
      $('shapeHint').textContent = stretchToggle.checked
        ? 'Your image has a different shape, so it is being distorted to fit.'
        : 'Your image has a different shape, so there will be empty space at the ' + (ratio > 1 ? 'top and bottom.' : 'left and right.');
    }
    $('shapeHint').hidden = !mismatch;
    $('matchBtn').disabled = !mismatch || exporting;
  }
  const thicknessVal = $('thicknessVal');

  function render(){
    const geo = computeGeometry();
    const valid = parseFloat(widthInput.value) > 0 && parseFloat(heightInput.value) > 0;
    updateControls(geo, valid);
    showPrice(geo, valid);
    let warn = valid ? '' : '<div class="warn warn-strong">Enter a width and height greater than 0.</div>';
    const tooBig = Math.max(geo.canvasW, geo.canvasH) > MAX_SIDE;
    downloadBtn.disabled = !img || !valid || exporting || tooBig;
    $('details').hidden = !img || !valid;
    emptyState.hidden = !!img;
    canvas.hidden = !img;
    $('dimLabel').textContent = valid ? 'With margin: ' + sizeText(geo.wIn + geo.marginIn * 2, geo.hIn + geo.marginIn * 2) +
      ' · ' + geo.canvasW + ' × ' + geo.canvasH + ' px' : '';

    // While a size is being retyped, keep showing the last good preview
    if(!img || !valid){ warnBox.innerHTML = warn; applyZoom(); return; }

    if(tooBig) warn += '<div class="warn warn-strong">Print is too large. Lower the size or DPI.</div>';
    else if(geo.canvasW * geo.canvasH > 200e6) warn +=
      '<div class="warn">Very large output. It may take several minutes or fail to download. Lower the DPI if it does.</div>';

    const k = Math.min(1, PREVIEW_SIDE / Math.max(geo.canvasW, geo.canvasH));
    canvas.width = Math.max(1, Math.round(geo.canvasW * k));
    canvas.height = Math.max(1, Math.round(geo.canvasH * k));
    canvas.classList.toggle('transparent-bg', bgType.value === 'transparent');
    ctx.setTransform(k, 0, 0, k, 0, 0);
    const grommetCount = paint(ctx, geo, proxy);
    if(guideToggle.checked) drawGuides(geo, k, grommetCount);
    applyZoom();

    // Is the image sharp enough at the size it is really drawn? Stretching scales each side separately.
    const dx = img.naturalWidth / geo.wIn, dy = img.naturalHeight / geo.hIn;
    const effDpi = stretchToggle.checked ? Math.min(dx, dy) : Math.max(dx, dy);
    if(Math.round(effDpi) < geo.dpi){
      warn += '<div class="warn' + (effDpi < geo.dpi * 0.6 ? ' warn-strong' : '') + '">' +
        'Your image is only about ' + Math.round(effDpi) + ' DPI at this print size (target: ' + geo.dpi + '). ' +
        'It may look soft or blurry. Use a higher-resolution image or a smaller print size.</div>';
    }
    if(warnBox.innerHTML !== warn) warnBox.innerHTML = warn;

    $('statsBox').innerHTML =
      '<b>Print area:</b> ' + geo.imgWpx + ' × ' + geo.imgHpx + ' px<br>' +
      '<b>Margin:</b> ' + geo.marginPx + ' px per side (' + geo.marginIn + ' in @ ' + geo.dpi + ' DPI)<br>' +
      '<b>Final canvas:</b> ' + geo.canvasW + ' × ' + geo.canvasH + ' px<br>' +
      (cornerToggle.checked ? '<b>Line weight:</b> ' + geo.thicknessPx.toFixed(2) + ' px<br>' : '') +
      '<b>Image resolution:</b> ~' + Math.round(effDpi) + ' DPI at this size<br>' +
      (grommetToggle.checked ? '<b>Grommets placed:</b> ' + grommetCount + '<br>' : '') +
      '<b>Uncompressed size:</b> ~' + (geo.canvasW * geo.canvasH * 4 / 1048576).toFixed(1) + ' MB';
  }

  let queued = false;
  function schedule(){
    if(queued) return;
    queued = true;
    requestAnimationFrame(() => { queued = false; render(); });
  }

  /* ---------- Settings: change, remember, reset ---------- */

  const isCheck = el => el.type === 'checkbox';

  function save(){
    try{
      localStorage.setItem(STORE, JSON.stringify(Object.fromEntries(
        SETTINGS.map(el => [el.id, isCheck(el) ? el.checked : el.value]))));
    }catch(e){ /* storage blocked: settings just aren't remembered */ }
  }

  function restore(){
    let saved = null;
    try{ saved = JSON.parse(localStorage.getItem(STORE)); }catch(e){}
    if(!saved) return;
    SETTINGS.forEach(el => {
      const v = saved[el.id];
      if(isCheck(el)){ if(typeof v === 'boolean') el.checked = v; }
      else if(typeof v === 'string' && v && (!el.options || [...el.options].some(o => o.value === v))) el.value = v;
    });
  }

  function changed(){ notify(''); save(); schedule(); }

  // Sets the print size in inches, shown in whichever unit is selected
  function setSize(wIn, hIn){
    const per = inchesFrom(1, unitSelect.value, computeGeometry().dpi);
    const places = unitSelect.value === 'px' ? 0 : 4;
    widthInput.value = +(wIn / per).toFixed(places);
    heightInput.value = +(hIn / per).toFixed(places);
  }

  let lastUnit;
  SETTINGS.forEach(el => el.addEventListener('input', () => {
    if(el === unitSelect){          // keep the same real size when the unit changes
      const next = unitSelect.value;
      unitSelect.value = lastUnit;
      const geo = computeGeometry();
      unitSelect.value = next;
      if(parseFloat(widthInput.value) > 0 && parseFloat(heightInput.value) > 0) setSize(geo.wIn, geo.hIn);
      lastUnit = next;
    }
    changed();
  }));

  PRESETS.forEach(([w, h]) => {
    const b = document.createElement('button');
    b.type = 'button'; b.textContent = w + ' × ' + h;
    b.onclick = () => { setSize(w * 12, h * 12); changed(); };
    $('presets').append(b);
  });
  $('swapBtn').onclick = () => {
    [widthInput.value, heightInput.value] = [heightInput.value, widthInput.value];
    changed();
  };
  $('matchBtn').onclick = () => {   // keep the width, take the height from the image
    const geo = computeGeometry();
    setSize(geo.wIn, geo.wIn * img.naturalHeight / img.naturalWidth);
    changed();
  };
  $('resetBtn').onclick = () => {
    SETTINGS.forEach(el => {
      if(isCheck(el)) el.checked = el.defaultChecked;
      else if(el.options) el.selectedIndex = [...el.options].findIndex(o => o.defaultSelected);
      else el.value = el.defaultValue;
    });
    lastUnit = unitSelect.value;
    changed();
  };

  const tabs = [...document.querySelectorAll('[role=tab]')];
  function showTab(tab){
    tabs.forEach(t => {
      const on = t === tab;
      t.setAttribute('aria-selected', on);
      t.tabIndex = on ? 0 : -1;
      $(t.getAttribute('aria-controls')).hidden = !on;
    });
  }
  tabs.forEach((t, i) => {
    t.onclick = () => showTab(t);
    t.onkeydown = e => {
      const step = e.key === 'ArrowRight' ? 1 : e.key === 'ArrowLeft' ? -1 : 0;
      if(!step) return;
      const next = tabs[(i + step + tabs.length) % tabs.length];
      showTab(next); next.focus();
    };
  });

  /* ---------- Opening files ---------- */

  let job = 0;                 // newest open request; older ones are dropped when they finish
  let pdf = null;              // {doc, name} for the PDF on screen
  let shownName = '';

  function busy(text){
    fileError.hidden = true;
    dropZone.classList.toggle('busy', !!text);
    fileName.textContent = text || shownName;
  }

  const scripts = {};
  function addScript(url){
    return scripts[url] = scripts[url] || new Promise((ok, fail) => {
      const el = document.createElement('script');
      el.src = url; el.onload = ok;
      el.onerror = () => { el.remove(); delete scripts[url]; fail(new Error('Check your internet connection and try again.')); };
      document.head.appendChild(el);
    });
  }

  async function decodeImage(blob){
    const el = new Image(), url = URL.createObjectURL(blob);
    try{
      await new Promise((ok, fail) => {
        el.onload = ok;
        el.onerror = () => fail(new Error('The image is damaged, too big, or a type this browser cannot show.'));
        el.src = url;
      });
      if(!el.naturalWidth || !el.naturalHeight) throw new Error('The image has no size of its own. Save it as PNG or PDF first.');
      if(el.decode) await el.decode().catch(() => {});   // decode off the main thread so the page doesn't freeze
    }catch(err){ URL.revokeObjectURL(url); throw err; }
    return {el, url, naturalWidth: el.naturalWidth, naturalHeight: el.naturalHeight};
  }

  async function pdfPage(doc, n){
    const page = await doc.getPage(n);
    const base = page.getViewport({scale: 1});
    const k = Math.min(10000 / Math.max(base.width, base.height), Math.sqrt(60e6 / (base.width * base.height)));
    const view = page.getViewport({scale: k});
    const c = document.createElement('canvas');
    c.width = Math.round(view.width); c.height = Math.round(view.height);
    await page.render({canvasContext: c.getContext('2d'), viewport: view}).promise;
    return {el: c, naturalWidth: c.width, naturalHeight: c.height};
  }

  async function largestPicture(file){
    await addScript('/vendor/jszip.min.js');
    const zip = await JSZip.loadAsync(file);
    let best = null, type = '';
    for(const f of zip.file(/^ppt\/media\/.+\.(png|jpe?g)$/i)){
      const data = await f.async('uint8array');
      if(!best || data.length > best.length){ best = data; type = /png$/i.test(f.name) ? 'image/png' : 'image/jpeg'; }
    }
    if(!best) throw new Error('No picture found. Save your slide as PDF, then open the PDF.');
    return decodeImage(new Blob([best], {type}));
  }

  function release(source){
    if(!source) return;
    if(source.url) URL.revokeObjectURL(source.url);
    else source.el.width = source.el.height = 0;      // free the PDF page's memory
  }

  function useImage(source, name, note){
    const k = Math.min(1, PREVIEW_SIDE / Math.max(source.naturalWidth, source.naturalHeight));
    const c = document.createElement('canvas');
    c.width = Math.max(1, Math.round(source.naturalWidth * k));
    c.height = Math.max(1, Math.round(source.naturalHeight * k));
    const cx = c.getContext('2d');
    cx.imageSmoothingQuality = 'high';
    cx.drawImage(shrink(source.el, c.width, c.height), 0, 0, c.width, c.height);
    release(img);
    img = source; proxy = c; zoom = 1;
    originalFileName = name.replace(/\.[^/.]+$/, '') || 'tarpaulin-print';
    shownName = name + (note || '');
    notify('');
  }

  function dropPdf(){
    if(pdf) pdf.doc.destroy();
    pdf = null; pageWrap.hidden = true;
  }

  // Runs one open request. The current artwork stays on screen until the new one is ready.
  async function open(text, load){
    if(exporting) return;
    const mine = ++job;
    busy(text);
    try{
      const done = await load();
      if(mine !== job){ done.discard(); return; }
      done.apply();
      busy('');
    }catch(err){
      if(mine !== job) return;
      busy('');
      fileError.textContent = 'Could not open the file. ' + err.message;
      fileError.hidden = false;
      if(pdf) pageInput.value = pdf.page;
    }
    schedule();
  }

  function openFile(file){
    if(!file) return;
    const name = file.name || 'pasted-image.png', ext = name.split('.').pop().toLowerCase();
    if(ext === 'pdf') return open('Reading PDF…', async () => {
      await addScript('/vendor/pdf.min.js');
      pdfjsLib.GlobalWorkerOptions.workerSrc = '/vendor/pdf.worker.min.js';
      const doc = await pdfjsLib.getDocument({data: await file.arrayBuffer(), isEvalSupported: false}).promise;
      let source;
      try{ source = await pdfPage(doc, 1); }catch(err){ doc.destroy(); throw err; }
      return {
        discard(){ release(source); doc.destroy(); },
        apply(){
          useImage(source, name, doc.numPages > 1 ? ' (page 1 of ' + doc.numPages + ')' : '');
          dropPdf();
          pdf = {doc, name, page: 1};
          pageInput.value = 1; pageInput.max = doc.numPages;
          $('pageTotal').textContent = 'of ' + doc.numPages;
          pageWrap.hidden = doc.numPages < 2;
        }
      };
    });
    const isPptx = ext === 'pptx';
    if(!isPptx && !file.type.startsWith('image/')) return open('', async () => { throw new Error('Use an image, PDF or PPTX.'); });
    return open(isPptx ? 'Reading PPTX…' : 'Opening image…', async () => {
      const source = await (isPptx ? largestPicture(file) : decodeImage(file));
      return {
        discard(){ release(source); },
        apply(){
          useImage(source, name, isPptx ? ' (largest picture only. For the whole slide, save as PDF.)' : '');
          dropPdf();
        }
      };
    });
  }

  pageInput.addEventListener('change', () => {
    if(!pdf || exporting) return;
    const current = pdf, n = Math.min(current.doc.numPages, Math.max(1, parseInt(pageInput.value, 10) || 1));
    pageInput.value = n;
    open('Opening page ' + n + '…', async () => {
      const source = await pdfPage(current.doc, n);
      return {
        discard(){ release(source); },
        apply(){ current.page = n; useImage(source, current.name, ' (page ' + n + ' of ' + current.doc.numPages + ')'); }
      };
    });
  });

  $('removeBtn').addEventListener('click', () => {
    if(!img || exporting) return;
    job++;
    release(img); dropPdf();
    img = proxy = null; shownName = '';
    canvas.width = canvas.height = 1;   // free memory
    busy(''); notify('');
    schedule();
    dropZone.focus();
  });

  const browse = () => { if(!exporting) fileInput.click(); };
  dropZone.onclick = emptyState.onclick = browse;
  fileInput.addEventListener('change', () => {
    openFile(fileInput.files[0]);
    fileInput.value = '';               // so the same file can be picked again
  });

  // Files can be dropped anywhere; a near miss no longer navigates away from the page
  let dragTimer;
  const hasFiles = e => e.dataTransfer && [...e.dataTransfer.types].includes('Files');
  const dragOff = () => { clearTimeout(dragTimer); document.body.classList.remove('dragging'); };
  window.addEventListener('dragover', e => {
    if(!hasFiles(e)) return;
    e.preventDefault();
    if(!exporting) document.body.classList.add('dragging');
    clearTimeout(dragTimer); dragTimer = setTimeout(dragOff, 250);
  });
  window.addEventListener('drop', e => {
    if(!hasFiles(e)) return;
    e.preventDefault(); dragOff();
    openFile(e.dataTransfer.files[0]);
  });
  window.addEventListener('paste', e => {
    const f = e.clipboardData && e.clipboardData.files[0];
    if(f){ e.preventDefault(); openFile(f); }
  });

  /* ---------- Zoom and pan ---------- */

  let zoom = 1;
  function applyZoom(){
    $('zoomVal').textContent = Math.round(zoom * 100) + '%';
    wrap.classList.toggle('pannable', !!img && zoom > 1);
    if(!img) return;
    const box = wrap.getBoundingClientRect();
    const fit = Math.min(1, box.width / canvas.width, box.height / canvas.height);
    // round down so "Fit" never adds scrollbars
    canvas.style.width = Math.max(1, Math.floor(canvas.width * fit * zoom)) + 'px';
    canvas.style.height = Math.max(1, Math.floor(canvas.height * fit * zoom)) + 'px';
  }

  // Zooms while keeping the given screen point (default: the middle) in place
  function setZoom(z, x, y){
    if(!img) return;
    const box = wrap.getBoundingClientRect();
    if(x === undefined){ x = box.left + box.width / 2; y = box.top + box.height / 2; }
    const a = canvas.getBoundingClientRect();
    const fx = (x - a.left) / a.width, fy = (y - a.top) / a.height;
    zoom = Math.min(8, Math.max(1, z));
    if(zoom < 1.02) zoom = 1;
    applyZoom();
    const b = canvas.getBoundingClientRect();
    wrap.scrollLeft += b.left + fx * b.width - x;
    wrap.scrollTop += b.top + fy * b.height - y;
  }
  $('zoomIn').onclick = () => setZoom(zoom * 1.25);
  $('zoomOut').onclick = () => setZoom(zoom / 1.25);
  $('zoomFit').onclick = () => setZoom(1);
  canvas.addEventListener('dblclick', e => setZoom(zoom > 1 ? 1 : 2.5, e.clientX, e.clientY));
  new ResizeObserver(applyZoom).observe(wrap);

  let altUsed = false;
  wrap.addEventListener('wheel', e => {
    if(!img) return;
    const d = (e.deltaY || e.deltaX) * (e.deltaMode === 1 ? 32 : 1);
    if(e.altKey || e.ctrlKey || e.metaKey){       // trackpad pinch arrives as Ctrl + wheel
      e.preventDefault(); altUsed = e.altKey;
      setZoom(zoom * Math.exp(-Math.max(-60, Math.min(60, d)) * (Math.abs(d) < 30 ? 0.01 : 0.0025)), e.clientX, e.clientY);
    } else if(e.shiftKey){
      e.preventDefault();
      wrap.scrollLeft += d;
    }
  }, {passive: false});
  // stop Alt from opening the browser menu after zooming
  window.addEventListener('keyup', e => { if(e.key === 'Alt' && altUsed){ e.preventDefault(); altUsed = false; } });

  // Drag with the mouse to move around (touch already scrolls natively)
  let pan = null;
  wrap.addEventListener('pointerdown', e => {
    if(e.pointerType !== 'mouse' || e.button !== 0 || e.target !== canvas || zoom <= 1) return;
    pan = {x: e.clientX, y: e.clientY, left: wrap.scrollLeft, top: wrap.scrollTop};
    wrap.setPointerCapture(e.pointerId);
    wrap.classList.add('panning');
  });
  wrap.addEventListener('pointermove', e => {
    if(!pan) return;
    wrap.scrollLeft = pan.left - (e.clientX - pan.x);
    wrap.scrollTop = pan.top - (e.clientY - pan.y);
  });
  wrap.addEventListener('lostpointercapture', () => { pan = null; wrap.classList.remove('panning'); });

  // Two-finger pinch
  let pinch = null;
  const gap = t => Math.hypot(t[0].clientX - t[1].clientX, t[0].clientY - t[1].clientY);
  wrap.addEventListener('touchstart', e => {
    pinch = img && e.touches.length === 2 ? {gap: gap(e.touches), zoom} : null;
    if(pinch) e.preventDefault();
  }, {passive: false});
  wrap.addEventListener('touchmove', e => {
    if(!pinch || e.touches.length !== 2) return;
    e.preventDefault();
    const [a, b] = e.touches;
    setZoom(pinch.zoom * gap(e.touches) / pinch.gap, (a.clientX + b.clientX) / 2, (a.clientY + b.clientY) / 2);
  }, {passive: false});
  wrap.addEventListener('touchend', () => { pinch = null; });

  /* ---------- Export ---------- */

  function notify(text, bad){
    const el = $('notice');
    el.textContent = text; el.hidden = !text;
    el.classList.toggle('warn-strong', !!bad);
  }

  function onProgress(done){
    prog.value = done;
    downloadBtn.textContent = 'Exporting… ' + Math.round(done * 100) + '%';
  }

  $('cancelBtn').addEventListener('click', () => { cancelled = true; });
  window.addEventListener('beforeunload', e => { if(exporting) e.preventDefault(); });

  downloadBtn.addEventListener('click', async () => {
    if(!img || exporting) return;
    const t0 = performance.now();
    job++; busy('');                    // an unfinished file open must not swap the artwork mid-export
    const name = originalFileName + '-print-ready.png';
    exporting = true; cancelled = false;
    notify('');
    prog.removeAttribute('value');      // indeterminate while preparing / fast encoding
    downloadBtn.textContent = 'Preparing…';
    downloadBtn.disabled = true;
    $('progWrap').hidden = false;
    const controls = [...document.querySelectorAll('.settings input, .settings select, .settings button')];
    controls.forEach(el => { el.disabled = true; });
    let message = '', bad = false;
    try{
      await nextFrame();                // let the progress bar paint immediately
      const geo = computeGeometry(), pre = preparePaint(geo), r = pre.rect;
      const src = shrink(img.el, r[2], r[3]);
      let blob = null;
      const canFast = geo.canvasW <= FAST_MAX_SIDE && geo.canvasH <= FAST_MAX_SIDE &&
        geo.canvasW * geo.canvasH <= FAST_MAX_PIXELS;
      if(canFast) blob = await exportFastPng(geo, src, pre);
      if(!blob){
        onProgress(0);
        blob = await exportTiledPng(geo, src, pre);
      }
      if(cancelled) throw new DOMException('Cancelled', 'AbortError');
      const url = URL.createObjectURL(blob), a = document.createElement('a');
      a.href = url; a.download = name;
      document.body.appendChild(a); a.click(); a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 60000);
      const secs = ((performance.now() - t0) / 1000).toFixed(1);
      message = 'Download started: ' + name + ' (' + (blob.size / 1048576).toFixed(1) + ' MB in ' + secs + 's)';
    }catch(err){
      if(err.name === 'AbortError') message = 'Export cancelled.';
      else { bad = true; message = 'Export failed: ' + (err.message || err.name) + '. Try a smaller size or lower DPI.'; }
    }
    controls.forEach(el => { el.disabled = false; });
    exporting = false;
    $('progWrap').hidden = true;
    prog.value = 0;
    downloadBtn.textContent = 'Download PNG';
    notify(message, bad);
    schedule();
  });

  restore();
  lastUnit = unitSelect.value;
  render();
})();
