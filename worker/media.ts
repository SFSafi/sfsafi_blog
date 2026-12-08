import { requireOwner, json, type OwnerEnv } from './owner';
import {
  DriveError,
  deleteFromDrive,
  isDriveConfigured,
  streamFromDrive,
  uploadToDrive,
  type DriveEnv,
} from './gdrive';

export interface MediaEnv extends OwnerEnv, DriveEnv {
  TRANSCODER_URL?: string;
  TRANSCODER_TOKEN?: string;
}

export interface MediaAssetRow {
  id: string;
  kind: 'image' | 'video';
  preset: 'original' | 'high' | 'standard' | 'economy';
  status: 'ready' | 'deleted';
  mime_type: string;
  byte_size: number;
  width: number;
  height: number;
  duration: number | null;
  alt: string;
  drive_file_id: string;
  thumb_drive_file_id: string | null;
  thumb_mime_type: string | null;
  thumb_byte_size: number | null;
  original_drive_file_id: string | null;
  original_mime_type: string | null;
  original_byte_size: number | null;
  original_sha256: string | null;
  keep_original: number;
  created_at: string;
}

const IMAGE_MAX_BYTES = 20 * 1024 * 1024;
const VIDEO_MAX_BYTES = 64 * 1024 * 1024;
const THUMB_MAX_BYTES = 2 * 1024 * 1024;

function sniffMedia(
  bytes: Uint8Array,
): { mime: string; ext: string; kind: 'image' | 'video' } | null {
  if (bytes.byteLength < 12) return null;
  // JPEG
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff)
    return { mime: 'image/jpeg', ext: 'jpg', kind: 'image' };
  // PNG
  if (
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47 &&
    bytes[4] === 0x0d &&
    bytes[5] === 0x0a &&
    bytes[6] === 0x1a &&
    bytes[7] === 0x0a
  )
    return { mime: 'image/png', ext: 'png', kind: 'image' };
  // WebP (RIFF....WEBP)
  if (
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  )
    return { mime: 'image/webp', ext: 'webp', kind: 'image' };
  // GIF87a / GIF89a
  if (
    bytes[0] === 0x47 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x38 &&
    (bytes[4] === 0x37 || bytes[4] === 0x39) &&
    bytes[5] === 0x61
  )
    return { mime: 'image/gif', ext: 'gif', kind: 'image' };
  // ISO-BMFF MP4 (ftyp at offset 4)
  if (
    bytes[4] === 0x66 &&
    bytes[5] === 0x74 &&
    bytes[6] === 0x79 &&
    bytes[7] === 0x70
  )
    return { mime: 'video/mp4', ext: 'mp4', kind: 'video' };
  return null;
}

async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', bytes as BufferSource);
  return [...new Uint8Array(digest)]
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

function serializeAsset(row: MediaAssetRow, refCount = 0) {
  return {
    id: row.id,
    kind: row.kind,
    preset: row.preset,
    mimeType: row.mime_type,
    byteSize: row.byte_size,
    width: row.width,
    height: row.height,
    duration: row.duration ?? undefined,
    alt: row.alt,
    storageKey: `/api/media/${row.id}`,
    thumbnailKey: row.thumb_drive_file_id
      ? `/api/media/${row.id}/thumb`
      : undefined,
    previewUrl: `/api/admin/media/assets/${row.id}/file`,
    thumbPreviewUrl: row.thumb_drive_file_id
      ? `/api/admin/media/assets/${row.id}/thumb`
      : `/api/admin/media/assets/${row.id}/file`,
    originalDownloadUrl: row.original_drive_file_id
      ? `/api/admin/media/assets/${row.id}/original`
      : undefined,
    thumbByteSize: row.thumb_byte_size ?? undefined,
    originalRetained: Boolean(row.keep_original),
    originalByteSize: row.original_byte_size ?? undefined,
    originalSha256: row.original_sha256 ?? undefined,
    refCount,
    createdAt: row.created_at,
  };
}

function buildStreamResponse(
  driveResponse: Response,
  fallbackMime: string,
  isPublic: boolean,
  downloadName?: string,
): Response {
  const headers = new Headers({
    'X-Content-Type-Options': 'nosniff',
    'Accept-Ranges': 'bytes',
    'Cache-Control': isPublic
      ? 'public, max-age=3600, stale-while-revalidate=86400'
      : 'private, no-store',
  });
  for (const name of ['Content-Length', 'Content-Range', 'Accept-Ranges']) {
    const value = driveResponse.headers.get(name);
    if (value) headers.set(name, value);
  }
  headers.set('Content-Type', fallbackMime);
  if (downloadName)
    headers.set(
      'Content-Disposition',
      `attachment; filename="${downloadName.replace(/[^a-zA-Z0-9._-]/g, '_')}"`,
    );
  return new Response(driveResponse.body, {
    status: driveResponse.status,
    headers,
  });
}

function transcoderBase(env: MediaEnv): URL | null {
  if (
    !env.TRANSCODER_URL ||
    !env.TRANSCODER_TOKEN ||
    env.TRANSCODER_TOKEN.length < 32
  )
    return null;
  try {
    const target = new URL(env.TRANSCODER_URL);
    if (
      target.protocol !== 'https:' ||
      target.username ||
      target.password ||
      target.search ||
      target.hash
    )
      return null;
    return target;
  } catch {
    return null;
  }
}

export async function publicMediaRoute(
  request: Request,
  env: MediaEnv,
): Promise<Response | null> {
  const url = new URL(request.url);
  const match = url.pathname.match(
    /^\/api\/media\/(media-[a-f0-9-]{36})(?:\/(thumb))?$/,
  );
  if (!match) return null;
  if (!['GET', 'HEAD'].includes(request.method))
    return json({ error: '请求方法不支持。' }, 405);
  if (!env.DB || !isDriveConfigured(env))
    return json({ error: '媒体存储服务未配置。' }, 503);
  const id = match[1];
  const wantThumb = match[2] === 'thumb';
  const row = await env.DB.prepare(
    "SELECT * FROM media_assets WHERE id=? AND status='ready'",
  )
    .bind(id)
    .first<MediaAssetRow>();
  if (!row) return new Response('Not found', { status: 404 });
  const published = await env.DB.prepare(
    "SELECT 1 AS ok FROM contents c, json_each(c.document,'$.media') m WHERE c.status='published' AND c.visibility='public' AND json_extract(c.document,'$.deletedAt') IS NULL AND json_extract(m.value,'$.id')=? LIMIT 1",
  )
    .bind(id)
    .first<{ ok: number }>();
  if (!published) return new Response('Not found', { status: 404 });
  const driveFileId =
    wantThumb && row.thumb_drive_file_id
      ? row.thumb_drive_file_id
      : row.drive_file_id;
  const mime =
    wantThumb && row.thumb_drive_file_id
      ? row.thumb_mime_type || 'image/webp'
      : row.mime_type;
  try {
    const upstream = await streamFromDrive(
      env,
      driveFileId,
      request.headers.get('Range'),
    );
    return buildStreamResponse(upstream, mime, true);
  } catch (error) {
    if (error instanceof DriveError)
      return json({ error: error.message }, error.status);
    return json({ error: '媒体读取失败，请稍后重试。' }, 502);
  }
}

async function handleDriveAssets(
  request: Request,
  env: MediaEnv,
  url: URL,
): Promise<Response | null> {
  if (url.pathname === '/api/admin/media/storage') {
    if (request.method !== 'GET')
      return json({ error: '请求方法不支持。' }, 405);
    return json({
      provider: 'google-drive',
      driveConfigured: isDriveConfigured(env),
      transcoderConfigured: Boolean(transcoderBase(env)),
      limits: {
        imageBytes: IMAGE_MAX_BYTES,
        videoBytes: VIDEO_MAX_BYTES,
        thumbBytes: THUMB_MAX_BYTES,
      },
    });
  }

  const assetMatch = url.pathname.match(
    /^\/api\/admin\/media\/assets(?:\/(media-[a-f0-9-]{36})(?:\/(file|thumb|original))?)?$/,
  );
  if (!assetMatch) return null;
  if (!env.DB) return json({ error: '数据库未配置。' }, 503);

  const assetId = assetMatch[1];
  const variant = assetMatch[2];

  // List assets
  if (!assetId && request.method === 'GET') {
    const rows = await env.DB.prepare(
      "SELECT m.*,(SELECT COUNT(*) FROM contents c,json_each(c.document,'$.media') jm WHERE json_extract(c.document,'$.deletedAt') IS NULL AND json_extract(jm.value,'$.id')=m.id) AS ref_count FROM media_assets m WHERE m.status='ready' ORDER BY m.created_at DESC LIMIT 50",
    ).all<MediaAssetRow & { ref_count: number }>();
    return json({
      provider: 'google-drive',
      driveConfigured: isDriveConfigured(env),
      transcoderConfigured: Boolean(transcoderBase(env)),
      items: rows.results.map((r) => serializeAsset(r, r.ref_count || 0)),
    });
  }

  // Upload asset to Google Drive
  if (!assetId && request.method === 'POST') {
    if (request.headers.get('Origin') !== url.origin)
      return json({ error: '请从本站上传。' }, 403);
    if (!isDriveConfigured(env))
      return json(
        { error: 'Google Drive 媒体存储尚未配置，请先完成 OAuth 凭据设置。' },
        503,
      );
    let form: FormData;
    try {
      form = await request.formData();
    } catch {
      return json({ error: '需要 multipart/form-data 上传请求。' }, 400);
    }
    const kind = String(form.get('kind') || '');
    const preset = String(form.get('preset') || 'standard');
    const keepOriginal =
      preset === 'original' || String(form.get('keepOriginal')) === 'true';
    const alt = String(form.get('alt') || '').trim();
    const width = Number(form.get('width') || 0);
    const height = Number(form.get('height') || 0);
    const durationRaw = form.get('duration');
    const duration =
      durationRaw !== null && String(durationRaw).trim() !== ''
        ? Number(durationRaw)
        : null;
    if (!['image', 'video'].includes(kind))
      return json({ error: '媒体类型无效。' }, 400);
    if (!['original', 'high', 'standard', 'economy'].includes(preset))
      return json({ error: '压缩档位无效。' }, 400);
    if ([...alt].length > 300)
      return json({ error: '替代文字最多 300 字。' }, 400);
    if (
      !Number.isInteger(width) ||
      width < 1 ||
      width > 16384 ||
      !Number.isInteger(height) ||
      height < 1 ||
      height > 16384
    )
      return json({ error: '媒体尺寸参数无效。' }, 400);
    if (
      duration !== null &&
      (!Number.isFinite(duration) || duration <= 0 || duration > 3600)
    )
      return json({ error: '视频时长参数无效。' }, 400);
    if (kind === 'video' && preset !== 'original')
      return json(
        {
          error:
            '非原素材视频档位须通过 FFmpeg 转码服务处理后再保存，禁止静默上传未转码视频。',
        },
        400,
      );

    const fileEntry = form.get('file');
    if (!(fileEntry instanceof File) || fileEntry.size <= 0)
      return json({ error: '请选择有效的媒体文件。' }, 400);
    const maxBytes = kind === 'video' ? VIDEO_MAX_BYTES : IMAGE_MAX_BYTES;
    if (fileEntry.size > maxBytes)
      return json(
        {
          error:
            kind === 'video'
              ? '视频不能超过 64 MiB。'
              : '图片不能超过 20 MiB。',
        },
        413,
      );
    const mainBytes = new Uint8Array(await fileEntry.arrayBuffer());
    const mainSniff = sniffMedia(mainBytes);
    if (!mainSniff || mainSniff.kind !== kind)
      return json(
        {
          error:
            kind === 'video'
              ? '仅支持网页兼容的 MP4 视频文件。'
              : '仅支持 JPEG、PNG、WebP 或 GIF 图片，不接受 SVG。',
        },
        400,
      );

    let thumbBytes: Uint8Array | undefined;
    let thumbSniff: { mime: string; ext: string; kind: 'image' | 'video' } | null =
      null;
    const thumbEntry = form.get('thumb');
    if (thumbEntry instanceof File && thumbEntry.size > 0) {
      if (thumbEntry.size > THUMB_MAX_BYTES)
        return json({ error: '缩略图或封面不能超过 2 MiB。' }, 413);
      thumbBytes = new Uint8Array(await thumbEntry.arrayBuffer());
      thumbSniff = sniffMedia(thumbBytes);
      if (
        !thumbSniff ||
        thumbSniff.kind !== 'image' ||
        thumbSniff.mime === 'image/gif'
      )
        return json({ error: '缩略图仅支持 JPEG、PNG 或 WebP。' }, 400);
    }

    let originalBytes: Uint8Array | undefined;
    let originalSniff: {
      mime: string;
      ext: string;
      kind: 'image' | 'video';
    } | null = null;
    const origEntry = form.get('original');
    if (keepOriginal && preset !== 'original') {
      if (!(origEntry instanceof File) || origEntry.size <= 0)
        return json({ error: '已开启保留原素材，但缺少原始文件。' }, 400);
      if (origEntry.size > maxBytes)
        return json({ error: '原素材文件超出大小限制。' }, 413);
      originalBytes = new Uint8Array(await origEntry.arrayBuffer());
      originalSniff = sniffMedia(originalBytes);
      if (!originalSniff || originalSniff.kind !== kind)
        return json({ error: '原素材文件格式不受支持。' }, 400);
    }

    const id = 'media-' + crypto.randomUUID();
    const uploadedDriveIds: string[] = [];
    try {
      const mainUpload = await uploadToDrive(env, {
        name: `${id}-${preset}.${mainSniff.ext}`,
        mimeType: mainSniff.mime,
        data: mainBytes,
      });
      uploadedDriveIds.push(mainUpload.id);

      let thumbDriveId: string | null = null;
      if (thumbBytes && thumbSniff) {
        const thumbUpload = await uploadToDrive(env, {
          name: `${id}-thumb.${thumbSniff.ext}`,
          mimeType: thumbSniff.mime,
          data: thumbBytes,
        });
        thumbDriveId = thumbUpload.id;
        uploadedDriveIds.push(thumbUpload.id);
      }

      let originalDriveId: string | null = null;
      let originalMime: string | null = null;
      let originalSize: number | null = null;
      let originalHash: string | null = null;

      if (preset === 'original') {
        originalDriveId = mainUpload.id;
        originalMime = mainSniff.mime;
        originalSize = mainBytes.byteLength;
        originalHash = await sha256Hex(mainBytes);
      } else if (keepOriginal && originalBytes && originalSniff) {
        const origUpload = await uploadToDrive(env, {
          name: `${id}-original.${originalSniff.ext}`,
          mimeType: originalSniff.mime,
          data: originalBytes,
        });
        uploadedDriveIds.push(origUpload.id);
        originalDriveId = origUpload.id;
        originalMime = originalSniff.mime;
        originalSize = originalBytes.byteLength;
        originalHash = await sha256Hex(originalBytes);
      }

      const now = new Date().toISOString();
      const row: MediaAssetRow = {
        id,
        kind: kind as 'image' | 'video',
        preset: preset as MediaAssetRow['preset'],
        status: 'ready',
        mime_type: mainSniff.mime,
        byte_size: mainBytes.byteLength,
        width,
        height,
        duration,
        alt,
        drive_file_id: mainUpload.id,
        thumb_drive_file_id: thumbDriveId,
        thumb_mime_type: thumbSniff?.mime || null,
        thumb_byte_size: thumbBytes?.byteLength ?? null,
        original_drive_file_id: originalDriveId,
        original_mime_type: originalMime,
        original_byte_size: originalSize,
        original_sha256: originalHash,
        keep_original: keepOriginal ? 1 : 0,
        created_at: now,
      };
      await env.DB.prepare(
        'INSERT INTO media_assets(id,kind,preset,status,mime_type,byte_size,width,height,duration,alt,drive_file_id,thumb_drive_file_id,thumb_mime_type,thumb_byte_size,original_drive_file_id,original_mime_type,original_byte_size,original_sha256,keep_original,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
      )
        .bind(
          row.id,
          row.kind,
          row.preset,
          row.status,
          row.mime_type,
          row.byte_size,
          row.width,
          row.height,
          row.duration,
          row.alt,
          row.drive_file_id,
          row.thumb_drive_file_id,
          row.thumb_mime_type,
          row.thumb_byte_size,
          row.original_drive_file_id,
          row.original_mime_type,
          row.original_byte_size,
          row.original_sha256,
          row.keep_original,
          row.created_at,
        )
        .run();
      return json(serializeAsset(row, 0), 201);
    } catch (error) {
      await Promise.all(
        uploadedDriveIds.map((fileId) => deleteFromDrive(env, fileId)),
      );
      if (error instanceof DriveError)
        return json({ error: error.message }, error.status);
      return json({ error: '媒体保存到 Google Drive 失败，请重试。' }, 502);
    }
  }

  // Owner private preview / download of a Drive asset
  if (assetId && variant && request.method === 'GET') {
    if (!isDriveConfigured(env))
      return json({ error: 'Google Drive 媒体存储尚未配置。' }, 503);
    const row = await env.DB.prepare(
      "SELECT * FROM media_assets WHERE id=? AND status='ready'",
    )
      .bind(assetId)
      .first<MediaAssetRow>();
    if (!row) return json({ error: '媒体不存在。' }, 404);
    let targetDriveId: string | null = row.drive_file_id;
    let mime = row.mime_type;
    let downloadName: string | undefined;
    if (variant === 'thumb') {
      targetDriveId = row.thumb_drive_file_id || row.drive_file_id;
      mime = row.thumb_drive_file_id
        ? row.thumb_mime_type || 'image/webp'
        : row.mime_type;
    } else if (variant === 'original') {
      targetDriveId = row.original_drive_file_id;
      mime = row.original_mime_type || row.mime_type;
      downloadName = `${row.id}-original`;
    }
    if (!targetDriveId) return json({ error: '该媒体未保留原素材。' }, 404);
    try {
      const upstream = await streamFromDrive(
        env,
        targetDriveId,
        request.headers.get('Range'),
      );
      return buildStreamResponse(upstream, mime, false, downloadName);
    } catch (error) {
      if (error instanceof DriveError)
        return json({ error: error.message }, error.status);
      return json({ error: '读取 Google Drive 媒体失败。' }, 502);
    }
  }

  // Delete asset (blocked while referenced by any non-deleted post)
  if (assetId && !variant && request.method === 'DELETE') {
    if (request.headers.get('Origin') !== url.origin)
      return json({ error: '请求来源无效。' }, 403);
    const row = await env.DB.prepare(
      "SELECT * FROM media_assets WHERE id=? AND status='ready'",
    )
      .bind(assetId)
      .first<MediaAssetRow>();
    if (!row) return json({ error: '媒体不存在或已删除。' }, 404);
    const ref = await env.DB.prepare(
      "SELECT COUNT(*) AS count FROM contents c, json_each(c.document,'$.media') m WHERE json_extract(c.document,'$.deletedAt') IS NULL AND json_extract(m.value,'$.id')=?",
    )
      .bind(assetId)
      .first<{ count: number }>();
    if ((ref?.count || 0) > 0)
      return json(
        { error: '该媒体仍被文章或动态引用，请先从内容中移除后再删除。' },
        409,
      );
    const driveIds = [
      ...new Set(
        [
          row.drive_file_id,
          row.thumb_drive_file_id,
          row.original_drive_file_id,
        ].filter(Boolean) as string[],
      ),
    ];
    await Promise.all(driveIds.map((fid) => deleteFromDrive(env, fid)));
    await env.DB.prepare("UPDATE media_assets SET status='deleted' WHERE id=?")
      .bind(assetId)
      .run();
    return json({ ok: true, id: assetId });
  }

  return json({ error: '请求方法不支持。' }, 405);
}

async function saveTranscodedJobToDrive(
  request: Request,
  env: MediaEnv,
  url: URL,
  jobId: string,
): Promise<Response> {
  if (request.method !== 'POST')
    return json({ error: '请求方法不支持。' }, 405);
  if (request.headers.get('Origin') !== url.origin)
    return json({ error: '请从本站保存。' }, 403);
  if (!env.DB) return json({ error: '数据库未配置。' }, 503);
  if (!isDriveConfigured(env))
    return json({ error: 'Google Drive 媒体存储尚未配置。' }, 503);
  const base = transcoderBase(env);
  if (!base)
    return json({ error: 'FFmpeg 服务尚未部署或配置。' }, 503);

  let alt = '';
  try {
    if (request.headers.get('Content-Type')?.includes('application/json')) {
      const body = (await request.json()) as { alt?: string };
      if (typeof body?.alt === 'string') alt = body.alt.trim().slice(0, 300);
    }
  } catch {
    return json({ error: 'JSON 无效。' }, 400);
  }

  const headers = { Authorization: 'Bearer ' + env.TRANSCODER_TOKEN };
  const jobUrl = new URL('/jobs/' + jobId, base);
  const jobRes = await fetch(jobUrl, {
    headers,
    signal: AbortSignal.timeout(20_000),
  });
  if (!jobRes.ok)
    return json({ error: '无法读取转码任务状态。' }, 502);
  const job = (await jobRes.json()) as {
    status?: string;
    preset?: string;
    result?: {
      output: { bytes: number; width: number; height: number; duration: number };
      originalRetained?: boolean;
      input?: { bytes: number; sha256?: string };
    };
  };
  if (job.status !== 'ready' || !job.result)
    return json({ error: '转码任务尚未完成，无法保存到 Google Drive。' }, 409);

  const preset = ['original', 'high', 'standard', 'economy'].includes(
    job.preset || '',
  )
    ? (job.preset as MediaAssetRow['preset'])
    : 'standard';
  const playbackRes = await fetch(new URL(`/jobs/${jobId}/playback`, base), {
    headers,
    signal: AbortSignal.timeout(60_000),
  });
  if (!playbackRes.ok)
    return json({ error: '读取转码播放版本失败。' }, 502);
  const playbackBytes = new Uint8Array(await playbackRes.arrayBuffer());
  const playbackSniff = sniffMedia(playbackBytes);
  if (!playbackSniff || playbackSniff.kind !== 'video')
    return json({ error: '转码播放版本格式校验失败。' }, 502);

  let posterBytes: Uint8Array | undefined;
  let posterSniff: { mime: string; ext: string; kind: 'image' | 'video' } | null =
    null;
  const posterRes = await fetch(new URL(`/jobs/${jobId}/poster`, base), {
    headers,
    signal: AbortSignal.timeout(20_000),
  });
  if (posterRes.ok) {
    posterBytes = new Uint8Array(await posterRes.arrayBuffer());
    posterSniff = sniffMedia(posterBytes);
  }

  let originalBytes: Uint8Array | undefined;
  if (job.result.originalRetained) {
    const origRes = await fetch(new URL(`/jobs/${jobId}/original`, base), {
      headers,
      signal: AbortSignal.timeout(60_000),
    });
    if (origRes.ok)
      originalBytes = new Uint8Array(await origRes.arrayBuffer());
  }

  const id = 'media-' + crypto.randomUUID();
  const uploadedDriveIds: string[] = [];
  try {
    const mainUpload = await uploadToDrive(env, {
      name: `${id}-${preset}.mp4`,
      mimeType: 'video/mp4',
      data: playbackBytes,
    });
    uploadedDriveIds.push(mainUpload.id);

    let thumbDriveId: string | null = null;
    if (posterBytes && posterSniff && posterSniff.kind === 'image') {
      const thumbUpload = await uploadToDrive(env, {
        name: `${id}-poster.${posterSniff.ext}`,
        mimeType: posterSniff.mime,
        data: posterBytes,
      });
      thumbDriveId = thumbUpload.id;
      uploadedDriveIds.push(thumbUpload.id);
    }

    let originalDriveId: string | null = null;
    let originalSha: string | null = null;
    if (originalBytes) {
      const origUpload = await uploadToDrive(env, {
        name: `${id}-original.bin`,
        mimeType: 'application/octet-stream',
        data: originalBytes,
      });
      originalDriveId = origUpload.id;
      uploadedDriveIds.push(origUpload.id);
      originalSha = await sha256Hex(originalBytes);
    }

    const now = new Date().toISOString();
    const row: MediaAssetRow = {
      id,
      kind: 'video',
      preset,
      status: 'ready',
      mime_type: 'video/mp4',
      byte_size: playbackBytes.byteLength,
      width: Math.max(1, Math.round(job.result.output.width)),
      height: Math.max(1, Math.round(job.result.output.height)),
      duration: job.result.output.duration,
      alt,
      drive_file_id: mainUpload.id,
      thumb_drive_file_id: thumbDriveId,
      thumb_mime_type: posterSniff?.mime || null,
      thumb_byte_size: posterBytes?.byteLength ?? null,
      original_drive_file_id: originalDriveId,
      original_mime_type: originalBytes ? 'application/octet-stream' : null,
      original_byte_size: originalBytes?.byteLength ?? null,
      original_sha256: originalSha,
      keep_original: originalBytes ? 1 : 0,
      created_at: now,
    };
    await env.DB.prepare(
      'INSERT INTO media_assets(id,kind,preset,status,mime_type,byte_size,width,height,duration,alt,drive_file_id,thumb_drive_file_id,thumb_mime_type,thumb_byte_size,original_drive_file_id,original_mime_type,original_byte_size,original_sha256,keep_original,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
    )
      .bind(
        row.id,
        row.kind,
        row.preset,
        row.status,
        row.mime_type,
        row.byte_size,
        row.width,
        row.height,
        row.duration,
        row.alt,
        row.drive_file_id,
        row.thumb_drive_file_id,
        row.thumb_mime_type,
        row.thumb_byte_size,
        row.original_drive_file_id,
        row.original_mime_type,
        row.original_byte_size,
        row.original_sha256,
        row.keep_original,
        row.created_at,
      )
      .run();
    return json(serializeAsset(row, 0), 201);
  } catch (error) {
    await Promise.all(
      uploadedDriveIds.map((fid) => deleteFromDrive(env, fid)),
    );
    if (error instanceof DriveError)
      return json({ error: error.message }, error.status);
    return json({ error: '保存转码视频到 Google Drive 失败。' }, 502);
  }
}

export async function mediaRoute(request: Request, env: MediaEnv) {
  const url = new URL(request.url);
  if (!url.pathname.startsWith('/api/admin/media')) return null;

  const denied = await requireOwner(request, env);
  if (denied) return denied;

  // Google Drive media library & upload routes
  const driveResult = await handleDriveAssets(request, env, url);
  if (driveResult) return driveResult;

  // Save completed FFmpeg job directly into Google Drive
  const saveMatch = url.pathname.match(
    /^\/api\/admin\/media\/jobs\/([a-f0-9-]{36})\/save$/,
  );
  if (saveMatch) return saveTranscodedJobToDrive(request, env, url, saveMatch[1]);

  // Existing FFmpeg transcoder proxy routes
  const match = url.pathname.match(
    /^\/api\/admin\/media(?:\/(health|jobs)(?:\/([a-f0-9-]{36})(?:\/(playback|poster|original))?)?)?$/,
  );
  if (!match || !match[1]) return json({ error: '接口不存在。' }, 404);
  const upload = match[1] === 'jobs' && !match[2];
  if (request.method !== (upload ? 'POST' : 'GET'))
    return json({ error: '请求方法不支持。' }, 405);
  if (upload && request.headers.get('Origin') !== url.origin)
    return json({ error: '请从本站上传。' }, 403);
  if (
    !env.TRANSCODER_URL ||
    !env.TRANSCODER_TOKEN ||
    env.TRANSCODER_TOKEN.length < 32
  )
    return json(
      { error: 'FFmpeg 服务尚未部署或配置，视频上传暂不可用。' },
      503,
    );
  const target = transcoderBase(env);
  if (!target) return json({ error: '转码服务地址须为 HTTPS 地址。' }, 503);
  target.pathname =
    '/' +
    match[1] +
    (match[2] ? '/' + match[2] : '') +
    (match[3] ? '/' + match[3] : '');
  const headers = new Headers({
    Authorization: 'Bearer ' + env.TRANSCODER_TOKEN,
  });
  if (upload) {
    const preset = url.searchParams.get('preset') || 'standard';
    if (!['high', 'standard', 'economy', 'original'].includes(preset))
      return json({ error: '压缩档位无效。' }, 400);
    const length = Number(request.headers.get('Content-Length'));
    if (
      !Number.isSafeInteger(length) ||
      length <= 0 ||
      length > 64 * 1024 * 1024
    )
      return json({ error: '请选择不超过 64 MiB 的视频。' }, 413);
    target.searchParams.set('preset', preset);
    target.searchParams.set(
      'keepOriginal',
      String(
        preset === 'original' ||
          url.searchParams.get('keepOriginal') === 'true',
      ),
    );
    headers.set('Content-Type', 'application/octet-stream');
    headers.set('Content-Length', String(length));
  } else if (request.headers.has('Range')) {
    headers.set('Range', request.headers.get('Range')!);
  }
  try {
    const response = await fetch(target, {
      method: request.method,
      headers,
      body: upload ? request.body : undefined,
      redirect: 'manual',
      signal: AbortSignal.timeout(upload ? 120000 : 20000),
    });
    if (
      response.status === 401 ||
      response.status >= 500 ||
      (response.status >= 300 && response.status < 400)
    )
      return json({ error: '转码服务连接或认证失败，请检查服务配置。' }, 502);
    const outgoing = new Headers({
      'Cache-Control': 'private, no-store',
      'X-Content-Type-Options': 'nosniff',
    });
    for (const name of [
      'Content-Type',
      'Content-Length',
      'Content-Range',
      'Accept-Ranges',
      'Content-Disposition',
    ]) {
      const value = response.headers.get(name);
      if (value) outgoing.set(name, value);
    }
    return new Response(response.body, {
      status: response.status,
      headers: outgoing,
    });
  } catch {
    return json(
      { error: '转码服务暂不可用；请稍后重试，未自动上传原素材。' },
      502,
    );
  }
}
