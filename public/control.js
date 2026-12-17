import { THEME_PRESETS, MicStreamer, connectWs } from './shared.js';

const ENGINE_LABELS = {
  qwen3: 'Qwen3-ASR 0.6B',
  parakeet: 'Parakeet-TDT 0.6B',
  sensevoice: 'SenseVoice',
};

const chipWs = document.getElementById('chipWs');
const chipEngine = document.getElementById('chipEngine');
const chipLatency = document.getElementById('chipLatency');
const brandSub = document.getElementById('brandSub');
const lanNotice = document.getElementById('lanNotice');
const lanInfo = document.getElementById('lanInfo');
const micSelect = document.getElementById('micSelect');
const btnRefreshMics = document.getElementById('btnRefreshMics');
const btnToggleMic = document.getElementById('btnToggleMic');
const btnPause = document.getElementById('btnPause');
const btnClear = document.getElementById('btnClear');
const vuFill = document.getElementById('vuFill');
const testInput = document.getElementById('testInput');
const btnTestSend = document.getElementById('btnTestSend');
const cGlossary = document.getElementById('cGlossary');
const cMeetingContext = document.getElementById('cMeetingContext');
const previewLog = document.getElementById('previewLog');

let settings = null;
let history = [];
let activeDraft = null;
let capturing = false;
let ownMic = false;
let glossaryTimer = null;
let contextTimer = null;
let asrReady = false;
let mtReady = false;
let engineLoading = false;
let availableAsrEngines = ['qwen3', 'parakeet', 'sensevoice'];

const canCaptureMic = MicStreamer.isSupported();
if (!canCaptureMic) {
  lanNotice.classList.add('show');
  btnToggleMic.disabled = true;
  btnToggleMic.textContent = '请在本机 localhost 开启拾音';
}

const ws = connectWs({
  onStatus(connected) {
    chipWs.className = connected ? 'status-chip ok' : 'status-chip warn';
    chipWs.innerHTML = connected
      ? '<span class="dot"></span><span>已连接</span>'
      : '<span class="dot"></span><span>重连中...</span>';
  },
  onMessage(msg) {
    if (msg.type === 'init') {
      settings = msg.settings;
      history = msg.history || [];
      activeDraft = msg.activeDraft || null;
      capturing = Boolean(msg.capturing);
      asrReady = Boolean(msg.asrReady);
      mtReady = Boolean(msg.mtReady);
      engineLoading = Boolean(msg.engineLoading);
      if (Array.isArray(msg.availableAsrEngines) && msg.availableAsrEngines.length) {
        availableAsrEngines = msg.availableAsrEngines;
        updateEngineOptions();
      }
      if (msg.onlineModelName) {
        brandSub.textContent = `100% 本地 CPU 离线推理 · ${msg.onlineModelName} + ${ENGINE_LABELS[settings.asrEngine] || settings.asrEngine} + Hy-MT3-1.8B`;
      }
      updateEngineStatus();
      updateMetrics(msg.metrics);
      if (msg.lanUrls?.length) {
        lanInfo.textContent = `局域网遥控: ${msg.lanUrls[0]}/control`;
      }
      syncAllControls();
      renderLog();
      updateCaptureUi();
    } else if (msg.type === 'settings') {
      const prevNs = settings?.micNoiseSuppression;
      const prevAec = settings?.micEchoCancellation;
      settings = msg.settings;
      syncAllControls();
      updateCaptureUi();
      updateEngineStatus();
      // If active mic DSP flags changed, seamlessly restart capture with new AudioConstraints
      if (ownMic && (prevNs !== settings.micNoiseSuppression || prevAec !== settings.micEchoCancellation)) {
        restartActiveMic();
      }
    } else if (msg.type === 'engine_status') {
      engineLoading = Boolean(msg.engineLoading);
      if (msg.settings) {
        settings = msg.settings;
        syncAllControls();
      }
      updateEngineStatus();
    } else if (msg.type === 'segment') {
      upsertSegment(msg.segment);
      if (msg.metrics) updateMetrics(msg.metrics);
    } else if (msg.type === 'discard') {
      if (activeDraft?.id === msg.id) activeDraft = null;
      renderLog();
    } else if (msg.type === 'clear') {
      history = [];
      activeDraft = null;
      renderLog();
    } else if (msg.type === 'capture_state') {
      capturing = Boolean(msg.capturing);
      updateCaptureUi();
    } else if (msg.type === 'release_audio') {
      stopLocalMic(false);
    }
  },
});

const mic = new MicStreamer({
  onChunk(pcm) {
    ws.sendBinary(pcm);
  },
  onLevel(rms) {
    const pct = Math.min(100, Math.round(rms * 360));
    vuFill.style.width = `${pct}%`;
  },
  onError(err) {
    alert(err.message || '麦克风采集失败');
  },
});

async function refreshMicDevices() {
  if (!canCaptureMic) {
    micSelect.innerHTML = '<option value="">仅限本机 localhost 选用</option>';
    return;
  }
  const prev = micSelect.value;
  const devices = await mic.listDevices();
  micSelect.innerHTML = '';
  if (devices.length === 0) {
    micSelect.innerHTML = '<option value="">默认系统麦克风</option>';
    return;
  }
  devices.forEach((d, idx) => {
    const opt = document.createElement('option');
    opt.value = d.deviceId;
    opt.textContent = d.label || `麦克风设备 ${idx + 1}（开始拾音后显示名称）`;
    micSelect.appendChild(opt);
  });
  if ([...micSelect.options].some((o) => o.value === prev)) {
    micSelect.value = prev;
  }
}

async function startLocalMic() {
  try {
    await mic.start(micSelect.value, {
      noiseSuppression: Boolean(settings?.micNoiseSuppression),
      echoCancellation: Boolean(settings?.micEchoCancellation),
    });
    ownMic = true;
    ws.sendJson({ type: 'claim_audio' });
    await refreshMicDevices();
    updateCaptureUi();
  } catch (err) {
    alert(err.message || '无法启动麦克风，请检查浏览器麦克风权限');
  }
}

async function restartActiveMic() {
  mic.stop();
  try {
    await mic.start(micSelect.value, {
      noiseSuppression: Boolean(settings?.micNoiseSuppression),
      echoCancellation: Boolean(settings?.micEchoCancellation),
    });
  } catch (err) {
    ownMic = false;
    ws.sendJson({ type: 'stop_audio' });
    updateCaptureUi();
    alert(err.message || '重启麦克风失败');
  }
}

function stopLocalMic(notify = true) {
  if (!ownMic) return;
  mic.stop();
  ownMic = false;
  if (notify) ws.sendJson({ type: 'stop_audio' });
  updateCaptureUi();
}

function updateCaptureUi() {
  if (canCaptureMic) {
    if (ownMic) {
      btnToggleMic.textContent = '停止麦克风拾音';
      btnToggleMic.className = 'btn btn-danger btn-lg';
    } else if (capturing) {
      btnToggleMic.textContent = '切换为本页拾音（其他页面正在拾音）';
      btnToggleMic.className = 'btn btn-primary btn-lg';
    } else {
      btnToggleMic.textContent = '开始麦克风实时翻译';
      btnToggleMic.className = 'btn btn-primary btn-lg';
    }
  }
  btnPause.textContent = settings?.paused ? '继续翻译' : '暂停';
  btnPause.className = settings?.paused ? 'btn btn-primary btn-lg' : 'btn btn-lg';
}

function updateEngineOptions() {
  const sel = document.getElementById('cAsrEngine');
  for (const opt of sel.options) {
    const installed = availableAsrEngines.includes(opt.value);
    opt.disabled = !installed;
    if (!opt.dataset.baseText) opt.dataset.baseText = opt.textContent;
    opt.textContent = installed ? opt.dataset.baseText : `${opt.dataset.baseText} [未下载: npm run setup -- --${opt.value}]`;
  }
}

function updateEngineStatus() {
  const engineLabel = ENGINE_LABELS[settings?.asrEngine] || settings?.asrEngine || 'ASR';
  if (engineLoading) {
    chipEngine.className = 'status-chip warn';
    chipEngine.innerHTML = `<span class="dot"></span><span>正在切换 ${engineLabel}...</span>`;
    return;
  }
  const ok = asrReady && mtReady;
  chipEngine.className = ok ? 'status-chip ok' : 'status-chip warn';
  chipEngine.innerHTML = ok
    ? `<span class="dot"></span><span>${engineLabel} + Hy-MT3 就绪</span>`
    : '<span class="dot"></span><span>模型加载中...</span>';
}

function updateMetrics(m) {
  if (!m) return;
  const parts = [];
  if (m.lastAsrMs) parts.push(`ASR ${m.lastAsrMs}ms`);
  if (m.lastTtftMs) parts.push(`首字 ${m.lastTtftMs}ms`);
  if (m.lastMtMs) parts.push(`译文 ${m.lastMtMs}ms`);
  chipLatency.textContent = parts.length ? parts.join(' · ') : '延迟: 待测';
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
  renderLog();
}

function renderLog() {
  const items = [...history.slice(-30)];
  if (activeDraft) items.push(activeDraft);
  if (items.length === 0) {
    previewLog.innerHTML =
      '<div style="color:var(--ui-muted);font-size:13px;">尚无记录。点击“开始麦克风实时翻译”或在上方输入测试句子。</div>';
    return;
  }

  previewLog.innerHTML = '';
  for (const item of items.slice().reverse()) {
    const div = document.createElement('div');
    div.className = `log-item ${item.status === 'draft' ? 'draft' : ''}`;

    const meta = document.createElement('div');
    meta.className = 'log-meta';
    const badge =
      item.status === 'draft'
        ? '实时草稿'
        : item.status === 'refining'
        ? '精译定稿中...'
        : '已定稿';
    const timeStr = new Date(item.ts || Date.now()).toLocaleTimeString('zh-CN', { hour12: false });
    const engStr = item.asrEngine ? ` · ${ENGINE_LABELS[item.asrEngine] || item.asrEngine}` : '';
    const statStr = item.mtMs ? ` (${item.asrMs || 0}ms / ${item.mtMs}ms)` : '';
    meta.innerHTML = `<span>${badge}${engStr}${statStr}</span><span>${timeStr}</span>`;

    const dst = document.createElement('div');
    dst.className = 'log-dst';
    dst.textContent = item.translation || (item.status === 'draft' && settings?.accentStableMode ? '（稳健模式：等待定稿精译）' : '...');

    const src = document.createElement('div');
    src.className = 'log-src';
    src.textContent = item.source || '';

    div.append(meta, dst, src);
    previewLog.appendChild(div);
  }
}

function pushPatch(patch) {
  ws.sendJson({ type: 'update_settings', patch });
}

// Control bindings
btnRefreshMics.addEventListener('click', refreshMicDevices);
btnToggleMic.addEventListener('click', () => {
  if (ownMic) stopLocalMic(true);
  else startLocalMic();
});
btnPause.addEventListener('click', () => {
  if (settings) pushPatch({ paused: !settings.paused });
});
btnClear.addEventListener('click', () => ws.sendJson({ type: 'clear' }));

function sendTestText() {
  const txt = testInput.value.trim();
  if (!txt) return;
  ws.sendJson({ type: 'test_text', text: txt });
  testInput.value = '';
}
btnTestSend.addEventListener('click', sendTestText);
testInput.addEventListener('keydown', (e) => {
  if (e.key === 'Enter') sendTestText();
});

// Segmented buttons
document.querySelectorAll('.seg-group[data-setting]').forEach((group) => {
  const key = group.dataset.setting;
  group.addEventListener('click', (e) => {
    const btn = e.target.closest('.seg-btn');
    if (!btn) return;
    pushPatch({ [key]: btn.dataset.val });
  });
});

// Theme preset buttons
document.getElementById('themePresets').addEventListener('click', (e) => {
  const btn = e.target.closest('.seg-btn');
  if (!btn) return;
  const theme = btn.dataset.theme;
  const preset = THEME_PRESETS[theme];
  if (preset) pushPatch({ theme, ...preset });
});

// Singapore meeting 1-click preset
document.getElementById('btnSgPreset').addEventListener('click', () => {
  const sgBg =
    '新加坡商业/技术会议，发言人多为印度口音及新加坡华裔英语口音（可能含 Singlish 语气词、连读吞音或中英混说），请结合商务上下文准确意译。';
  cMeetingContext.value = sgBg;
  pushPatch({
    asrEngine: availableAsrEngines.includes('qwen3') ? 'qwen3' : settings?.asrEngine || 'sensevoice',
    meetingContext: sgBg,
    accentRepair: true,
    accentStableMode: true,
    vadThreshold: 0.25,
    vadMinSilence: 0.75,
    micNoiseSuppression: false,
    micEchoCancellation: false,
  });
});

// Debounced textareas
cGlossary.addEventListener('input', () => {
  clearTimeout(glossaryTimer);
  glossaryTimer = setTimeout(() => {
    pushPatch({ glossary: cGlossary.value });
  }, 350);
});

cMeetingContext.addEventListener('input', () => {
  clearTimeout(contextTimer);
  contextTimer = setTimeout(() => {
    pushPatch({ meetingContext: cMeetingContext.value });
  }, 350);
});

const bind = (id, key, transform = (v) => v, event = 'input') => {
  const el = document.getElementById(id);
  el.addEventListener(event, () => {
    const val = el.type === 'checkbox' ? el.checked : transform(el.value);
    const patch = { [key]: val };
    if (['bgColor', 'bgOpacity', 'textColor', 'sourceColor', 'draftColor'].includes(key)) {
      patch.theme = 'custom';
    }
    pushPatch(patch);
  });
  return el;
};

const elAsrEngine = bind('cAsrEngine', 'asrEngine', String, 'change');
const elVadThr = bind('cVadThr', 'vadThreshold', Number, 'change');
const elVadSil = bind('cVadSil', 'vadMinSilence', Number, 'change');
// Also live-update slider labels while dragging
document.getElementById('cVadThr').addEventListener('input', (e) => {
  document.getElementById('vVadThr').textContent = Number(e.target.value).toFixed(2);
});
document.getElementById('cVadSil').addEventListener('input', (e) => {
  document.getElementById('vVadSil').textContent = `${Number(e.target.value).toFixed(2)}s`;
});

const elAccentStable = bind('cAccentStable', 'accentStableMode', Boolean, 'change');
const elMicNs = bind('cMicNs', 'micNoiseSuppression', Boolean, 'change');
const elMicAec = bind('cMicAec', 'micEchoCancellation', Boolean, 'change');
const elAccentRepair = bind('cAccentRepair', 'accentRepair', Boolean, 'change');
const elUseContext = bind('cUseContext', 'useContext', Boolean, 'change');
const elFontFamily = bind('cFontFamily', 'fontFamily', String, 'change');
const elFontSize = bind('cFontSize', 'fontSize', Number);
const elSourceSize = bind('cSourceSize', 'sourceFontSize', Number);
const elLineHeight = bind('cLineHeight', 'lineHeight', Number);
const elFontWeight = bind('cFontWeight', 'fontWeight', Number);
const elMaxLines = bind('cMaxLines', 'maxLines', Number);
const elBarHeight = bind('cBarHeight', 'barHeight', Number);
const elPadX = bind('cPadX', 'paddingX', Number);
const elBgColor = bind('cBgColor', 'bgColor', String);
const elBgOpacity = bind('cBgOpacity', 'bgOpacity', Number);
const elTextColor = bind('cTextColor', 'textColor', String);
const elSourceColor = bind('cSourceColor', 'sourceColor', String);
const elDraftColor = bind('cDraftColor', 'draftColor', String);
const elSwapOrder = bind('cSwapOrder', 'swapOrder', Boolean, 'change');
const elShadow = bind('cShadow', 'textShadow', Boolean, 'change');
const elStatusDot = bind('cStatusDot', 'showStatusDot', Boolean, 'change');
const elClock = bind('cClock', 'showClock', Boolean, 'change');
const elAutoHide = bind('cAutoHide', 'autoHideCursor', Boolean, 'change');

document.getElementById('btnResetStyle').addEventListener('click', () => {
  pushPatch({
    layout: 'fullscreen',
    langView: 'bilingual',
    swapOrder: false,
    fontSize: 54,
    sourceFontSize: 24,
    lineHeight: 1.35,
    maxLines: 6,
    barHeight: 28,
    paddingX: 6,
    align: 'left',
    fontFamily: 'system',
    fontWeight: 700,
    theme: 'cinema',
    ...THEME_PRESETS.cinema,
    showStatusDot: true,
    showClock: false,
    autoHideCursor: true,
  });
});

function syncAllControls() {
  if (!settings) return;
  document.querySelectorAll('.seg-group[data-setting]').forEach((group) => {
    const key = group.dataset.setting;
    group.querySelectorAll('.seg-btn').forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.val === settings[key]);
    });
  });
  document.querySelectorAll('#themePresets .seg-btn').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.theme === settings.theme);
  });

  if (document.activeElement !== cGlossary && cGlossary.value !== (settings.glossary || '')) {
    cGlossary.value = settings.glossary || '';
  }
  if (document.activeElement !== cMeetingContext && cMeetingContext.value !== (settings.meetingContext || '')) {
    cMeetingContext.value = settings.meetingContext || '';
  }

  elAsrEngine.value = settings.asrEngine || 'qwen3';
  elVadThr.value = settings.vadThreshold;
  document.getElementById('vVadThr').textContent = Number(settings.vadThreshold).toFixed(2);
  elVadSil.value = settings.vadMinSilence;
  document.getElementById('vVadSil').textContent = `${Number(settings.vadMinSilence).toFixed(2)}s`;
  elAccentStable.checked = Boolean(settings.accentStableMode);
  elMicNs.checked = Boolean(settings.micNoiseSuppression);
  elMicAec.checked = Boolean(settings.micEchoCancellation);
  elAccentRepair.checked = Boolean(settings.accentRepair);
  elUseContext.checked = Boolean(settings.useContext);

  elFontFamily.value = settings.fontFamily;
  elFontSize.value = settings.fontSize;
  document.getElementById('vFontSize').textContent = `${settings.fontSize}px`;
  elSourceSize.value = settings.sourceFontSize;
  document.getElementById('vSourceSize').textContent = `${settings.sourceFontSize}px`;
  elLineHeight.value = settings.lineHeight;
  document.getElementById('vLineHeight').textContent = String(settings.lineHeight);
  elFontWeight.value = settings.fontWeight;
  document.getElementById('vFontWeight').textContent = String(settings.fontWeight);
  elMaxLines.value = settings.maxLines;
  document.getElementById('vMaxLines').textContent = String(settings.maxLines);
  elBarHeight.value = settings.barHeight;
  document.getElementById('vBarHeight').textContent = `${settings.barHeight}%`;
  elPadX.value = settings.paddingX;
  document.getElementById('vPadX').textContent = `${settings.paddingX}%`;
  elBgColor.value = settings.bgColor;
  elBgOpacity.value = settings.bgOpacity;
  document.getElementById('vBgOpacity').textContent = `${settings.bgOpacity}%`;
  elTextColor.value = settings.textColor;
  elSourceColor.value = settings.sourceColor;
  elDraftColor.value = settings.draftColor;
  elSwapOrder.checked = Boolean(settings.swapOrder);
  elShadow.checked = Boolean(settings.textShadow);
  elStatusDot.checked = Boolean(settings.showStatusDot);
  elClock.checked = Boolean(settings.showClock);
  elAutoHide.checked = Boolean(settings.autoHideCursor);
}

refreshMicDevices();
