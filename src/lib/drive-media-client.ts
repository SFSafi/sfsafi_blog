export type MediaPreset = 'standard' | 'high' | 'economy' | 'original';

export interface UploadedDriveAsset {
  id: string;
  kind: 'image' | 'video';
  preset: MediaPreset;
  mimeType: string;
  byteSize: number;
  width: number;
  height: number;
  duration?: number;
  alt: string;
  storageKey: string;
  thumbnailKey?: string;
  previewUrl: string;
  thumbPreviewUrl: string;
  originalDownloadUrl?: string;
  thumbByteSize?: number;
  originalRetained: boolean;
  originalByteSize?: number;
  originalSha256?: string;
  refCount: number;
  createdAt: string;
}

export interface StorageStatus {
  provider: 'google-drive';
  driveConfigured: boolean;
  transcoderConfigured: boolean;
  limits: {
    imageBytes: number;
    videoBytes: number;
    thumbBytes: number;
  };
}

const PRESET_SPEC: Record<
  Exclude<MediaPreset, 'original'>,
  { maxEdge: number; quality: number }
> = {
  high: { maxEdge: 2560, quality: 0.9 },
  standard: { maxEdge: 1920, quality: 0.8 },
  economy: { maxEdge: 1280, quality: 0.65 },
};

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  return `${(bytes / 1024 / 1024).toFixed(2)} MiB`;
}

async function isAnimatedGif(file: File): Promise<boolean> {
  if (file.type !== 'image/gif' && !file.name.toLowerCase().endsWith('.gif'))
    return false;
  const buf = new Uint8Array(await file.slice(0, 512 * 1024).arrayBuffer());
  if (
    buf.length < 14 ||
    buf[0] !== 0x47 ||
    buf[1] !== 0x49 ||
    buf[2] !== 0x46
  )
    return false;
  // Count Graphic Control Extension blocks (0x21 0xF9 0x04)
  let frames = 0;
  for (let i = 13; i < buf.length - 2; i++) {
    if (buf[i] === 0x21 && buf[i + 1] === 0xf9 && buf[i + 2] === 0x04) {
      frames++;
      if (frames > 1) return true;
    }
  }
  return false;
}

async function decodeImage(
  file: File,
): Promise<{ width: number; height: number; draw: (ctx: CanvasRenderingContext2D, w: number, h: number) => void; close: () => void }> {
  if (typeof createImageBitmap === 'function') {
    const bitmap = await createImageBitmap(file, {
      imageOrientation: 'from-image',
    });
    return {
      width: bitmap.width,
      height: bitmap.height,
      draw: (ctx, w, h) => ctx.drawImage(bitmap, 0, 0, w, h),
      close: () => bitmap.close(),
    };
  }
  const url = URL.createObjectURL(file);
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = () => reject(Error('图片解码失败，请更换文件。'));
      el.src = url;
    });
    return {
      width: img.naturalWidth,
      height: img.naturalHeight,
      draw: (ctx, w, h) => ctx.drawImage(img, 0, 0, w, h),
      close: () => URL.revokeObjectURL(url),
    };
  } catch (error) {
    URL.revokeObjectURL(url);
    throw error;
  }
}

async function encodeCanvas(
  draw: (ctx: CanvasRenderingContext2D, w: number, h: number) => void,
  width: number,
  height: number,
  quality: number,
): Promise<Blob> {
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d');
  if (!ctx) throw Error('浏览器不支持画布处理。');
  ctx.clearRect(0, 0, width, height);
  draw(ctx, width, height);
  const blob = await new Promise<Blob | null>((resolve) =>
    canvas.toBlob(resolve, 'image/webp', quality),
  );
  if (blob && blob.type === 'image/webp') return blob;
  const fallback = await new Promise<Blob | null>((resolve) =>
    canvas.toBlob(resolve, 'image/jpeg', quality),
  );
  if (!fallback) throw Error('图片编码失败，请重试。');
  return fallback;
}

export interface PreparedMedia {
  kind: 'image' | 'video';
  preset: MediaPreset;
  keepOriginal: boolean;
  file: Blob;
  fileName: string;
  thumb?: Blob;
  original?: File;
  width: number;
  height: number;
  duration?: number;
  inputBytes: number;
  outputBytes: number;
  warning?: string;
}

export async function prepareImageForUpload(
  file: File,
  preset: MediaPreset,
  keepOriginal: boolean,
): Promise<PreparedMedia> {
  if (file.type === 'image/svg+xml' || file.name.toLowerCase().endsWith('.svg'))
    throw Error('不支持上传 SVG 矢量图，请使用 JPEG、PNG、WebP 或 GIF。');
  if (preset !== 'original' && (await isAnimatedGif(file)))
    throw Error(
      '检测到动图 GIF；当前浏览器压缩会丢失动画，请切换为“原素材”档位以保留完整动图。',
    );
  const decoded = await decodeImage(file);
  try {
    const srcW = decoded.width;
    const srcH = decoded.height;
    if (!srcW || !srcH) throw Error('无法读取图片尺寸。');

    const thumbScale = Math.min(1, 960 / Math.max(srcW, srcH));
    const thumbW = Math.max(1, Math.round(srcW * thumbScale));
    const thumbH = Math.max(1, Math.round(srcH * thumbScale));
    const thumb = await encodeCanvas(decoded.draw, thumbW, thumbH, 0.78);

    if (preset === 'original') {
      return {
        kind: 'image',
        preset,
        keepOriginal: true,
        file,
        fileName: file.name || 'original.bin',
        thumb,
        width: srcW,
        height: srcH,
        inputBytes: file.size,
        outputBytes: file.size,
      };
    }

    const spec = PRESET_SPEC[preset];
    const scale = Math.min(1, spec.maxEdge / Math.max(srcW, srcH));
    const outW = Math.max(1, Math.round(srcW * scale));
    const outH = Math.max(1, Math.round(srcH * scale));
    const encoded = await encodeCanvas(
      decoded.draw,
      outW,
      outH,
      spec.quality,
    );
    const warning =
      encoded.size > file.size
        ? `提示：压缩后体积（${formatBytes(encoded.size)}）大于原文件（${formatBytes(file.size)}），可切换“原素材”或更省空间档位。`
        : undefined;
    return {
      kind: 'image',
      preset,
      keepOriginal,
      file: encoded,
      fileName: `image.${encoded.type === 'image/webp' ? 'webp' : 'jpg'}`,
      thumb: outW > 960 || outH > 960 ? thumb : undefined,
      original: keepOriginal ? file : undefined,
      width: outW,
      height: outH,
      inputBytes: file.size,
      outputBytes: encoded.size,
      warning,
    };
  } finally {
    decoded.close();
  }
}

export async function prepareOriginalVideoForUpload(
  file: File,
): Promise<PreparedMedia> {
  if (
    file.type !== 'video/mp4' &&
    !file.name.toLowerCase().endsWith('.mp4')
  )
    throw Error('直传原素材仅支持网页兼容的 MP4 视频；其他格式需先接入 FFmpeg 转码。');
  const url = URL.createObjectURL(file);
  try {
    const meta = await new Promise<{
      width: number;
      height: number;
      duration: number;
      thumb?: Blob;
    }>((resolve, reject) => {
      const video = document.createElement('video');
      video.muted = true;
      video.playsInline = true;
      video.preload = 'metadata';
      const timer = setTimeout(() => {
        resolve({ width: 1280, height: 720, duration: 1 });
      }, 6000);
      video.onloadedmetadata = async () => {
        const w = video.videoWidth || 1280;
        const h = video.videoHeight || 720;
        const d = Number.isFinite(video.duration) && video.duration > 0 ? video.duration : 1;
        clearTimeout(timer);
        resolve({ width: w, height: h, duration: d });
      };
      video.onerror = () => {
        clearTimeout(timer);
        reject(Error('无法解析该 MP4 视频，请确认文件完整且浏览器可播放。'));
      };
      video.src = url;
    });
    return {
      kind: 'video',
      preset: 'original',
      keepOriginal: true,
      file,
      fileName: file.name || 'video.mp4',
      thumb: meta.thumb,
      width: meta.width,
      height: meta.height,
      duration: meta.duration,
      inputBytes: file.size,
      outputBytes: file.size,
    };
  } finally {
    URL.revokeObjectURL(url);
  }
}

export function uploadPreparedMedia(
  prepared: PreparedMedia,
  alt: string,
  onProgress?: (pct: number) => void,
): { promise: Promise<UploadedDriveAsset>; abort: () => void } {
  const form = new FormData();
  form.set('kind', prepared.kind);
  form.set('preset', prepared.preset);
  form.set('keepOriginal', String(prepared.keepOriginal));
  form.set('alt', alt.trim());
  form.set('width', String(prepared.width));
  form.set('height', String(prepared.height));
  if (prepared.duration) form.set('duration', String(prepared.duration));
  form.set('file', prepared.file, prepared.fileName);
  if (prepared.thumb) form.set('thumb', prepared.thumb, 'thumb.webp');
  if (prepared.original)
    form.set('original', prepared.original, prepared.original.name || 'original');

  const xhr = new XMLHttpRequest();
  const promise = new Promise<UploadedDriveAsset>((resolve, reject) => {
    xhr.open('POST', '/api/admin/media/assets');
    xhr.timeout = 120_000;
    xhr.upload.onprogress = (event) => {
      if (event.lengthComputable && onProgress)
        onProgress((event.loaded / event.total) * 100);
    };
    xhr.onload = () => {
      try {
        const data = JSON.parse(xhr.responseText);
        if (xhr.status !== 201)
          reject(Error(data.error || '上传到 Google Drive 失败。'));
        else resolve(data as UploadedDriveAsset);
      } catch {
        reject(Error('登录已失效或服务返回异常，请刷新页面重试。'));
      }
    };
    xhr.onerror = () => reject(Error('上传连接失败，所选文件仍在设备中。'));
    xhr.ontimeout = () => reject(Error('上传超时，请重试。'));
    xhr.onabort = () => reject(Error('已取消本次上传。'));
    xhr.send(form);
  });
  return { promise, abort: () => xhr.abort() };
}
