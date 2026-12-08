import {
  formatBytes,
  prepareImageForUpload,
  prepareOriginalVideoForUpload,
  uploadPreparedMedia,
  type MediaPreset,
  type StorageStatus,
  type UploadedDriveAsset,
} from './drive-media-client';

const form = document.querySelector<HTMLFormElement>('#media-form')!;
const fieldset = form.querySelector<HTMLFieldSetElement>('fieldset')!;
const status = document.querySelector<HTMLElement>('#media-status')!;
const input = form.elements.namedItem('file') as HTMLInputElement;
const preset = form.elements.namedItem('preset') as HTMLSelectElement;
const keep = form.elements.namedItem('keepOriginal') as HTMLInputElement;
const progress =
  document.querySelector<HTMLProgressElement>('#media-progress')!;
const cancel = document.querySelector<HTMLButtonElement>('#media-cancel')!;
const retry = document.querySelector<HTMLButtonElement>('#media-retry')!;
const result = document.querySelector<HTMLElement>('#media-result')!;
const base = '/api/admin/media';
let upload: XMLHttpRequest | undefined;
let timer: ReturnType<typeof setTimeout> | undefined;
let driveConfigured = false;
const size = (bytes: number) => (bytes / 1024 / 1024).toFixed(2) + ' MiB';

async function get(path: string) {
  const response = await fetch(base + path, {
    signal: AbortSignal.timeout(15000),
  });
  if (!response.headers.get('Content-Type')?.includes('application/json'))
    throw Error('登录已失效，请刷新页面重新登录。');
  const data = await response.json();
  if (!response.ok) throw Error(data.error || '读取失败。');
  return data;
}

// --- Google Drive Media Library ---
const driveForm = document.querySelector<HTMLFormElement>('#drive-upload-form');
const driveFieldset =
  document.querySelector<HTMLFieldSetElement>('#drive-fieldset');
const driveStatus = document.querySelector<HTMLElement>('#drive-status');
const driveProgress =
  document.querySelector<HTMLProgressElement>('#drive-progress');
const driveCancel =
  document.querySelector<HTMLButtonElement>('#drive-cancel');
const driveLibrary = document.querySelector<HTMLElement>('#drive-library');
let activeDriveAbort: (() => void) | undefined;

function renderDriveLibrary(items: UploadedDriveAsset[]) {
  if (!driveLibrary) return;
  if (!items.length) {
    driveLibrary.innerHTML = '<p class="muted">Google Drive 媒体库里还没有已上传文件。</p>';
    return;
  }
  driveLibrary.replaceChildren(
    ...items.map((item) => {
      const card = document.createElement('div');
      card.className = 'media-asset-card';
      if (item.kind === 'image') {
        const img = document.createElement('img');
        img.src = item.thumbPreviewUrl;
        img.alt = item.alt || '已上传图片';
        img.loading = 'lazy';
        card.append(img);
      } else {
        const video = document.createElement('video');
        video.controls = true;
        video.playsInline = true;
        video.preload = 'metadata';
        video.src = item.previewUrl;
        if (item.thumbnailKey) video.poster = item.thumbPreviewUrl;
        card.append(video);
      }
      const meta = document.createElement('div');
      meta.className = 'media-asset-meta';
      const title = document.createElement('strong');
      title.textContent = `${item.kind === 'video' ? '视频' : '图片'} · ${item.preset} · ${item.width}×${item.height}`;
      const info = document.createElement('span');
      info.textContent =
        `${formatBytes(item.byteSize)}` +
        (item.originalRetained && item.originalByteSize
          ? `（保留原素材 ${formatBytes(item.originalByteSize)}）`
          : '') +
        ` · 引用 ${item.refCount} 次`;
      const actions = document.createElement('div');
      actions.className = 'admin-post-actions';
      if (item.originalDownloadUrl) {
        const dl = document.createElement('a');
        dl.href = item.originalDownloadUrl;
        dl.textContent = '原素材 ↓';
        actions.append(dl);
      }
      const del = document.createElement('button');
      del.type = 'button';
      del.className = 'danger';
      del.textContent = item.refCount > 0 ? '引用中不可删' : '删除';
      del.disabled = item.refCount > 0;
      del.addEventListener('click', async () => {
        if (!confirm('确认从 Google Drive 永久删除该媒体文件？')) return;
        del.disabled = true;
        try {
          const res = await fetch(`${base}/assets/${item.id}`, {
            method: 'DELETE',
          });
          const data = await res.json();
          if (!res.ok) throw Error(data.error || '删除失败。');
          await refreshDriveLibrary();
          if (driveStatus) driveStatus.textContent = '已从 Google Drive 删除该媒体。';
        } catch (err) {
          if (driveStatus)
            driveStatus.textContent =
              err instanceof Error ? err.message : '删除失败。';
          del.disabled = false;
        }
      });
      actions.append(del);
      meta.append(title, info, actions);
      card.append(meta);
      return card;
    }),
  );
}

async function refreshDriveLibrary() {
  if (!driveStatus || !driveFieldset) return;
  try {
    const info = (await get('/storage')) as StorageStatus;
    driveConfigured = info.driveConfigured;
    if (!info.driveConfigured) {
      driveFieldset.disabled = true;
      driveStatus.textContent =
        'Google Drive 媒体存储尚未配置 OAuth 凭据，上传功能已锁定（配置方法见 docs/google-drive-storage.md）。';
      return;
    }
    driveFieldset.disabled = false;
    const list = (await get('/assets')) as { items: UploadedDriveAsset[] };
    renderDriveLibrary(list.items);
    driveStatus.textContent = `Google Drive 已连接，当前共 ${list.items.length} 个媒体文件。`;
  } catch (err) {
    driveFieldset.disabled = true;
    driveStatus.textContent =
      err instanceof Error ? err.message : '无法读取 Google Drive 媒体状态。';
  }
}

if (driveForm && driveFieldset && driveStatus && driveProgress && driveCancel) {
  const drivePreset = driveForm.elements.namedItem(
    'preset',
  ) as HTMLSelectElement;
  const driveKeep = driveForm.elements.namedItem(
    'keepOriginal',
  ) as HTMLInputElement;
  const driveAlt = driveForm.elements.namedItem('alt') as HTMLInputElement;
  const driveFile = driveForm.elements.namedItem('file') as HTMLInputElement;

  driveForm.addEventListener('submit', (e) => e.preventDefault());
  drivePreset.addEventListener('change', () => {
    driveKeep.disabled = drivePreset.value === 'original';
    if (driveKeep.disabled) driveKeep.checked = true;
  });
  driveCancel.addEventListener('click', () => activeDriveAbort?.());

  driveFile.addEventListener('change', async () => {
    const file = driveFile.files?.[0];
    if (!file) return;
    const selectedPreset = drivePreset.value as MediaPreset;
    const keepOrig = selectedPreset === 'original' || driveKeep.checked;
    const isVideo =
      file.type.startsWith('video/') || file.name.toLowerCase().endsWith('.mp4');
    driveFieldset.disabled = true;
    driveProgress.hidden = false;
    driveProgress.value = 0;
    driveCancel.hidden = false;
    try {
      let prepared;
      if (isVideo) {
        if (selectedPreset !== 'original')
          throw Error(
            '非原素材视频档位请使用下方 FFmpeg 转码；直传兼容 MP4 请先显式选择“原素材”。',
          );
        driveStatus.textContent = `正在校验原素材 MP4（${formatBytes(file.size)}）…`;
        prepared = await prepareOriginalVideoForUpload(file);
      } else {
        driveStatus.textContent = `正在本地处理图片（${formatBytes(file.size)}）…`;
        prepared = await prepareImageForUpload(file, selectedPreset, keepOrig);
      }
      const savedPct =
        prepared.inputBytes > 0
          ? ((prepared.inputBytes - prepared.outputBytes) /
              prepared.inputBytes) *
            100
          : 0;
      driveStatus.textContent =
        `处理完成：${formatBytes(prepared.inputBytes)} → ${formatBytes(prepared.outputBytes)}（${prepared.width}×${prepared.height}）` +
        (savedPct > 0 ? `，减少 ${savedPct.toFixed(1)}%` : '') +
        (prepared.warning ? `；${prepared.warning}` : '') +
        '。正在上传到 Google Drive…';
      const task = uploadPreparedMedia(prepared, driveAlt.value, (pct) => {
        driveProgress.value = pct;
      });
      activeDriveAbort = task.abort;
      const uploaded = await task.promise;
      driveFile.value = '';
      driveAlt.value = '';
      await refreshDriveLibrary();
      driveStatus.textContent =
        `已保存到 Google Drive：${formatBytes(uploaded.byteSize)}（${uploaded.width}×${uploaded.height}）` +
        (prepared.warning ? `。${prepared.warning}` : '，现在可在写文页直接选用。');
    } catch (err) {
      driveStatus.textContent =
        err instanceof Error ? err.message : '媒体处理或上传失败。';
    } finally {
      activeDriveAbort = undefined;
      driveProgress.hidden = true;
      driveCancel.hidden = true;
      driveFieldset.disabled = !driveConfigured;
    }
  });
}

// --- Existing FFmpeg Transcoder Flow ---
async function poll(id: string) {
  try {
    const job = await get('/jobs/' + id);
    if (job.status === 'ready') {
      const data = job.result;
      status.textContent =
        `处理完成：原始 ${size(data.input.bytes)} → 播放版本 ${size(data.output.bytes)}；${data.output.width} × ${data.output.height}，${data.output.duration.toFixed(1)} 秒。实际保存 ${size(data.storedBytes)}。` +
        (data.savedRatio > 0
          ? `播放版本减少 ${(data.savedRatio * 100).toFixed(1)}%。`
          : data.warning);
      const video = document.createElement('video');
      video.controls = true;
      video.playsInline = true;
      video.preload = 'metadata';
      video.style.maxWidth = '100%';
      video.src = base + '/jobs/' + id + '/playback';
      video.poster = base + '/jobs/' + id + '/poster';
      result.replaceChildren(video);
      if (data.originalRetained) {
        const link = document.createElement('a');
        link.href = base + '/jobs/' + id + '/original';
        link.textContent = '下载保留的原素材';
        result.append(link);
      }
      if (driveConfigured) {
        const saveBtn = document.createElement('button');
        saveBtn.type = 'button';
        saveBtn.textContent = '保存到 Google Drive 媒体库';
        saveBtn.addEventListener('click', async () => {
          saveBtn.disabled = true;
          saveBtn.textContent = '正在写入 Google Drive…';
          try {
            const res = await fetch(`${base}/jobs/${id}/save`, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ alt: '' }),
            });
            const saved = await res.json();
            if (!res.ok) throw Error(saved.error || '保存失败。');
            saveBtn.textContent = '已保存到 Google Drive ✓';
            await refreshDriveLibrary();
          } catch (err) {
            saveBtn.disabled = false;
            saveBtn.textContent = '保存到 Google Drive 媒体库';
            status.textContent =
              err instanceof Error ? err.message : '保存到 Google Drive 失败。';
          }
        });
        result.append(saveBtn);
      }
      fieldset.disabled = false;
      return;
    }
    if (job.status === 'failed') throw Error(job.error || '转码失败。');
    status.textContent =
      job.status === 'processing'
        ? 'FFmpeg 正在转码，完成后会自动显示预览；可以稍后返回此页面。'
        : '视频已接收，等待转码；可以稍后返回此页面。';
    timer = setTimeout(() => void poll(id), 3000);
  } catch (error) {
    status.textContent =
      error instanceof Error ? error.message : '读取转码状态失败。';
    fieldset.disabled = false;
    retry.hidden = !input.files?.length;
  }
}

function start() {
  const file = input.files?.[0];
  if (!file) return;
  if (!file.size || file.size > 64 * 1024 * 1024) {
    status.textContent = '请选择不超过 64 MiB 的视频。';
    return;
  }
  if (timer) clearTimeout(timer);
  fieldset.disabled = true;
  retry.hidden = true;
  cancel.hidden = false;
  progress.hidden = false;
  progress.value = 0;
  result.replaceChildren();
  status.textContent = `正在上传 ${size(file.size)}；上传后自动转码。`;
  const xhr = new XMLHttpRequest();
  upload = xhr;
  xhr.open(
    'POST',
    base + '/jobs?preset=' + preset.value + '&keepOriginal=' + keep.checked,
  );
  xhr.timeout = 120000;
  xhr.setRequestHeader('Content-Type', 'application/octet-stream');
  xhr.upload.onprogress = (event) => {
    if (event.lengthComputable)
      progress.value = (event.loaded / event.total) * 100;
  };
  const failed = (message: string) => {
    status.textContent = message;
    fieldset.disabled = false;
    retry.hidden = false;
    cancel.hidden = true;
    progress.hidden = true;
    upload = undefined;
  };
  xhr.onload = () => {
    try {
      const data = JSON.parse(xhr.responseText);
      if (xhr.status !== 202) throw Error(data.error || '上传失败。');
      if (!/^[a-f0-9-]{36}$/.test(data.id)) throw Error('任务编号无效。');
      history.replaceState(null, '', '?job=' + data.id);
      cancel.hidden = true;
      progress.hidden = true;
      upload = undefined;
      void poll(data.id);
    } catch (error) {
      failed(
        error instanceof Error ? error.message : '上传失败，请重新登录或重试。',
      );
    }
  };
  xhr.onerror = () => failed('上传连接失败，所选文件仍在设备中。');
  xhr.ontimeout = () => failed('上传超时，请重试。');
  xhr.onabort = () => failed('已取消本次上传。');
  xhr.send(file);
}

form.addEventListener('submit', (event) => event.preventDefault());
preset.addEventListener('change', () => {
  keep.disabled = preset.value === 'original';
  if (keep.disabled) keep.checked = true;
});
input.addEventListener('change', start);
retry.addEventListener('click', start);
cancel.addEventListener('click', () => upload?.abort());
window.addEventListener('pagehide', () => {
  if (timer) clearTimeout(timer);
});

void (async () => {
  await refreshDriveLibrary();
  try {
    await get('/health');
    const id = new URLSearchParams(location.search).get('job');
    if (id && /^[a-f0-9-]{36}$/.test(id)) await poll(id);
    else {
      fieldset.disabled = false;
      status.textContent =
        '服务已连接。选择视频后自动上传并转码，默认标准档、不保留原素材。';
    }
  } catch (error) {
    status.textContent =
      error instanceof Error ? error.message : '服务不可用。';
  }
})();
