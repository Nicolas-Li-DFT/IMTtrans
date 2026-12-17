import { THEME_PRESETS, FONT_FAMILIES, hexToRgba, MicStreamer, connectWs } from './shared.js';

const stage = document.getElementById('stage');
const subtitleList = document.getElementById('subtitleList');
const emptyHint = document.getElementById('emptyHint');
const statusPill = document.getElementById('statusPill');
const liveDot = document.getElementById('liveDot');
const statusText = document.getElementById('statusText');
const clockPill = document.getElementById('clockPill');
const drawer = document.getElementById('drawer');
const btnMic = document.getElementById('btnMic');
const btnFullscreen = document.getElementById('btnFullscreen');
const btnPause = document.getElementById('btnPause');
const btnClear = document.getElementById('btnClear');
const btnDrawer = document.getElementById('btnDrawer');
const btnCloseDrawer = document.getElementById('btnCloseDrawer');

let settings = null;
let history = [];
let activeDraft = null;
let capturing = false;
let ownMic = false;
let hideTimer = null;

// DOM cache per segment id so updates never trigger fade-in flicker
const itemNodes = new Map();

const ws = connectWs({
  onStatus(connected) {
    if (!connected) {
      statusText.textContent = '重连中...';
      liveDot.className = 'live-dot';
    }
  },
  onMessage(msg) {
    if (msg.type === 'init') {
      settings = msg.settings;
      history = msg.history || [];
      activeDraft = msg.activeDraft || null;
      capturing = Boolean(msg.capturing);
      applySettings();
      syncDrawerControls();
      renderAll();
      updateHud();
    } else if (msg.type === 'settings') {
      settings = msg.settings;
      applySettings();
      syncDrawerControls();
      renderAll();
      updateHud();
    } else if (msg.type === 'segment') {
      upsertSegment(msg.segment);
    } else if (msg.type === 'discard') {
      if (activeDraft?.id === msg.id) activeDraft = null;
      removeNode(msg.id);
      renderAll();
    } else if (msg.type === 'clear') {
      history = [];
      activeDraft = null;
      itemNodes.clear();
      subtitleList.innerHTML = '';
      subtitleList.appendChild(emptyHint);
      emptyHint.style.display = '';
    } else if (msg.type === 'capture_state') {
      capturing = Boolean(msg.capturing);
      updateHud();
    } else if (msg.type === 'engine_status') {
      if (msg.settings) {
        settings = msg.settings;
        syncDrawerControls();
      }
      updateHud();
    } else if (msg.type === 'release_audio') {
      stopLocalMic(false);
    }
  },
});

const mic = new MicStreamer({
  onChunk(pcm) {
    ws.sendBinary(pcm);
  },
  onError(err) {
    console.error(err);
  },
});

async function startLocalMic() {
  try {
    await mic.start('', {
      noiseSuppression: Boolean(settings?.micNoiseSuppression),
      echoCancellation: Boolean(settings?.micEchoCancellation),
    });
    ownMic = true;
    ws.sendJson({ type: 'claim_audio' });
    updateHud();
  } catch (err) {
    alert(err.message || '无法启动麦克风');
  }
}

function stopLocalMic(notify = true) {
  if (!ownMic) return;
  mic.stop();
  ownMic = false;
  if (notify) ws.sendJson({ type: 'stop_audio' });
  updateHud();
}

function toggleMic() {
  if (ownMic) stopLocalMic(true);
  else startLocalMic();
}

function updateHud() {
  if (!settings) return;
  statusPill.style.display = settings.showStatusDot ? 'inline-flex' : 'none';
  clockPill.style.display = settings.showClock ? 'inline-flex' : 'none';

  if (settings.paused) {
    liveDot.className = 'live-dot paused';
    statusText.textContent = '已暂停';
  } else if (capturing) {
    liveDot.className = 'live-dot active';
    statusText.textContent = ownMic ? '本屏实时拾音' : '实时同传中';
  } else {
    liveDot.className = 'live-dot';
    statusText.textContent = '待机';
  }

  btnMic.textContent = ownMic ? '停止拾音 (Space)' : '开始拾音 (Space)';
  btnMic.className = ownMic ? 'quick-btn danger' : 'quick-btn primary';
  btnPause.textContent = settings.paused ? '恢复翻译 (P)' : '暂停 (P)';
}

function applySettings() {
  if (!settings) return;
  const root = document.documentElement.style;
  const isChroma = settings.theme === 'chroma-green' || settings.theme === 'chroma-blue';
  const isBar = settings.layout === 'bottom' || settings.layout === 'top';

  const bgFull = hexToRgba(settings.bgColor, settings.bgOpacity);
  const bgBar = hexToRgba(settings.bgColor, Math.min(96, settings.bgOpacity));

  root.setProperty('--sub-bg', isBar && !isChroma ? 'transparent' : bgFull);
  root.setProperty('--sub-bar-bg', bgBar);
  root.setProperty('--sub-text', settings.textColor);
  root.setProperty('--sub-src-color', settings.sourceColor);
  root.setProperty('--sub-draft-color', settings.draftColor);
  root.setProperty('--sub-font-size', `${settings.fontSize}px`);
  root.setProperty('--sub-src-size', `${settings.sourceFontSize}px`);
  root.setProperty('--sub-line-height', String(settings.lineHeight));
  root.setProperty('--sub-font-weight', String(settings.fontWeight));
  root.setProperty('--sub-pad-x', `${settings.paddingX}vw`);
  root.setProperty('--sub-bar-h', `${settings.barHeight}vh`);
  root.setProperty('--sub-align', settings.align);
  root.setProperty('--sub-font', FONT_FAMILIES[settings.fontFamily] || FONT_FAMILIES.system);

  // In bottom/top bar mode on a standalone monitor, keep a solid dark backdrop unless chroma
  if (isBar) {
    document.body.style.background = isChroma ? settings.bgColor : '#000000';
  } else {
    document.body.style.background = bgFull;
  }

  document.body.classList.toggle('with-shadow', Boolean(settings.textShadow));
  document.body.classList.toggle('chroma-mode', isChroma);

  stage.className = `display-stage layout-${settings.layout}`;
}

function upsertSegment(seg) {
  if (seg.status === 'draft') {
    activeDraft = seg;
  } else {
    if (activeDraft?.id === seg.id) activeDraft = null;
    const idx = history.findIndex((h) => h.id === seg.id);
    if (idx >= 0) history[idx] = seg;
    else history.push(seg);
    if (history.length > 200) history.shift();
  }
  renderAll();
}

function removeNode(id) {
  const el = itemNodes.get(id);
  if (el && el.parentNode) el.parentNode.removeChild(el);
  itemNodes.delete(id);
}

function getVisibleList() {
  if (!settings) return [];
  let maxItems = Number(settings.maxLines || 6);
  if (settings.layout === 'bottom' || settings.layout === 'top') {
    maxItems = Math.min(maxItems, 2);
  } else if (settings.layout === 'center') {
    maxItems = Math.min(maxItems, 2);
  }

  const combined = [...history];
  if (activeDraft) combined.push(activeDraft);
  return combined.slice(-maxItems);
}

function renderAll() {
  if (!settings) return;
  const visible = getVisibleList();

  if (visible.length === 0) {
    for (const id of [...itemNodes.keys()]) removeNode(id);
    emptyHint.style.display = '';
    if (!emptyHint.parentNode) subtitleList.appendChild(emptyHint);
    return;
  }
  emptyHint.style.display = 'none';

  const visibleIds = new Set(visible.map((v) => v.id));
  for (const id of [...itemNodes.keys()]) {
    if (!visibleIds.has(id)) removeNode(id);
  }

  visible.forEach((seg, index) => {
    let el = itemNodes.get(seg.id);
    if (!el) {
      el = document.createElement('div');
      el.dataset.id = String(seg.id);
      const dst = document.createElement('div');
      dst.className = 'sub-dst';
      const src = document.createElement('div');
      src.className = 'sub-src';
      el.appendChild(dst);
      el.appendChild(src);
      itemNodes.set(seg.id, el);
      subtitleList.appendChild(el);
    }

    const isLatest = index === visible.length - 1;
    const age = visible.length - 1 - index;
    const classes = ['sub-item'];
    if (settings.langView === 'split') classes.push('lang-split');
    if (settings.swapOrder) classes.push('swap-order');
    if (seg.status === 'draft') classes.push('is-draft');
    else if (seg.status === 'refining') classes.push('is-refining');
    else if (!isLatest) classes.push(age >= 2 ? 'is-history-older' : 'is-history');
    el.className = classes.join(' ');

    const dstEl = el.querySelector('.sub-dst');
    const srcEl = el.querySelector('.sub-src');

    const hideDraftDst = seg.status === 'draft' && Boolean(settings.accentStableMode);
    if (hideDraftDst) {
      if (settings.langView === 'target-only') {
        dstEl.style.display = '';
        if (dstEl.textContent !== '…') dstEl.textContent = '…';
      } else {
        dstEl.style.display = 'none';
      }
    } else {
      dstEl.style.display = '';
      const dstText = seg.translation || (seg.status === 'draft' ? '...' : '');
      if (dstEl.textContent !== dstText) dstEl.textContent = dstText;
    }

    if (settings.langView === 'target-only') {
      srcEl.style.display = 'none';
    } else {
      srcEl.style.display = '';
      if (srcEl.textContent !== (seg.source || '')) {
        srcEl.textContent = seg.source || '';
      }
    }

    // Keep DOM order aligned
    if (subtitleList.children[index] !== el) {
      subtitleList.appendChild(el);
    }
  });
}

// Auto-hide mouse & quickbar after inactivity
function wakeControls() {
  document.body.classList.add('show-controls');
  document.body.classList.remove('hide-cursor');
  clearTimeout(hideTimer);
  hideTimer = setTimeout(() => {
    if (!drawer.classList.contains('open')) {
      document.body.classList.remove('show-controls');
      if (settings?.autoHideCursor) {
        document.body.classList.add('hide-cursor');
      }
    }
  }, 2400);
}

window.addEventListener('mousemove', wakeControls);
window.addEventListener('mousedown', wakeControls);
wakeControls();

// Clock tick
setInterval(() => {
  if (settings?.showClock) {
    clockPill.textContent = new Date().toLocaleTimeString('zh-CN', { hour12: false });
  }
}, 1000);

// Quickbar buttons
btnMic.addEventListener('click', toggleMic);
btnFullscreen.addEventListener('click', toggleFullscreen);
btnPause.addEventListener('click', () => {
  if (!settings) return;
  ws.sendJson({ type: 'update_settings', patch: { paused: !settings.paused } });
});
btnClear.addEventListener('click', () => ws.sendJson({ type: 'clear' }));
btnDrawer.addEventListener('click', () => drawer.classList.toggle('open'));
btnCloseDrawer.addEventListener('click', () => drawer.classList.remove('open'));

function toggleFullscreen() {
  if (!document.fullscreenElement) {
    document.documentElement.requestFullscreen?.().catch(() => {});
  } else {
    document.exitFullscreen?.().catch(() => {});
  }
}

document.addEventListener('fullscreenchange', () => {
  btnFullscreen.textContent = document.fullscreenElement ? '退出全屏 (F)' : '全屏 (F)';
});

// Keyboard shortcuts
window.addEventListener('keydown', (e) => {
  if (['INPUT', 'TEXTAREA', 'SELECT'].includes(document.activeElement?.tagName)) return;
  if (e.code === 'Space') {
    e.preventDefault();
    toggleMic();
  } else if (e.key === 'f' || e.key === 'F') {
    toggleFullscreen();
  } else if (e.key === 's' || e.key === 'S') {
    drawer.classList.toggle('open');
    wakeControls();
  } else if (e.key === 'p' || e.key === 'P') {
    if (settings) ws.sendJson({ type: 'update_settings', patch: { paused: !settings.paused } });
  } else if (e.key === 'c' || e.key === 'C') {
    ws.sendJson({ type: 'clear' });
  } else if (e.key === '+' || e.key === '=') {
    if (settings) {
      const next = Math.min(110, settings.fontSize + 4);
      ws.sendJson({ type: 'update_settings', patch: { fontSize: next } });
    }
  } else if (e.key === '-' || e.key === '_') {
    if (settings) {
      const next = Math.max(24, settings.fontSize - 4);
      ws.sendJson({ type: 'update_settings', patch: { fontSize: next } });
    }
  } else if (e.key === 'Escape' && drawer.classList.contains('open')) {
    drawer.classList.remove('open');
  }
});

// Quick Drawer controls binding
function pushPatch(patch) {
  ws.sendJson({ type: 'update_settings', patch });
}

document.querySelectorAll('#drawer .seg-group').forEach((group) => {
  const key = group.dataset.setting;
  group.addEventListener('click', (e) => {
    const btn = e.target.closest('.seg-btn');
    if (!btn) return;
    pushPatch({ [key]: btn.dataset.val });
  });
});

const dAsrEngine = document.getElementById('dAsrEngine');
const dAccentStable = document.getElementById('dAccentStable');
const dTheme = document.getElementById('dTheme');
const dFontSize = document.getElementById('dFontSize');
const dSourceSize = document.getElementById('dSourceSize');
const dMaxLines = document.getElementById('dMaxLines');
const dPadX = document.getElementById('dPadX');
const dSwapOrder = document.getElementById('dSwapOrder');
const dShadow = document.getElementById('dShadow');
const dClock = document.getElementById('dClock');

dAsrEngine.addEventListener('change', () => pushPatch({ asrEngine: dAsrEngine.value }));
dAccentStable.addEventListener('change', () => pushPatch({ accentStableMode: dAccentStable.checked }));
dTheme.addEventListener('change', () => {
  const preset = THEME_PRESETS[dTheme.value];
  if (preset) pushPatch({ theme: dTheme.value, ...preset });
});
dFontSize.addEventListener('input', () => pushPatch({ fontSize: Number(dFontSize.value) }));
dSourceSize.addEventListener('input', () => pushPatch({ sourceFontSize: Number(dSourceSize.value) }));
dMaxLines.addEventListener('input', () => pushPatch({ maxLines: Number(dMaxLines.value) }));
dPadX.addEventListener('input', () => pushPatch({ paddingX: Number(dPadX.value) }));
dSwapOrder.addEventListener('change', () => pushPatch({ swapOrder: dSwapOrder.checked }));
dShadow.addEventListener('change', () => pushPatch({ textShadow: dShadow.checked }));
dClock.addEventListener('change', () => pushPatch({ showClock: dClock.checked }));

function syncDrawerControls() {
  if (!settings) return;
  document.querySelectorAll('#drawer .seg-group').forEach((group) => {
    const key = group.dataset.setting;
    group.querySelectorAll('.seg-btn').forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.val === settings[key]);
    });
  });
  dAsrEngine.value = settings.asrEngine || 'qwen3';
  dAccentStable.checked = Boolean(settings.accentStableMode);
  if (THEME_PRESETS[settings.theme]) dTheme.value = settings.theme;
  dFontSize.value = settings.fontSize;
  document.getElementById('dFontSizeVal').textContent = `${settings.fontSize}px`;
  dSourceSize.value = settings.sourceFontSize;
  document.getElementById('dSourceSizeVal').textContent = `${settings.sourceFontSize}px`;
  dMaxLines.value = settings.maxLines;
  document.getElementById('dMaxLinesVal').textContent = String(settings.maxLines);
  dPadX.value = settings.paddingX;
  document.getElementById('dPadXVal').textContent = `${settings.paddingX}%`;
  dSwapOrder.checked = Boolean(settings.swapOrder);
  dShadow.checked = Boolean(settings.textShadow);
  dClock.checked = Boolean(settings.showClock);
}
