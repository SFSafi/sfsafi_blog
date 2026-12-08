export interface DriveEnv {
  GDRIVE_CLIENT_ID?: string;
  GDRIVE_CLIENT_SECRET?: string;
  GDRIVE_REFRESH_TOKEN?: string;
  GDRIVE_FOLDER_ID?: string;
}

export class DriveError extends Error {
  status: number;
  constructor(message: string, status = 502) {
    super(message);
    this.status = status;
  }
}

interface TokenCache {
  key: string;
  token: string;
  expiresAt: number;
}

let cachedToken: TokenCache | undefined;

export function isDriveConfigured(env: DriveEnv): boolean {
  return Boolean(
    env.GDRIVE_CLIENT_ID?.trim() &&
    env.GDRIVE_CLIENT_SECRET?.trim() &&
    env.GDRIVE_REFRESH_TOKEN?.trim() &&
    env.GDRIVE_FOLDER_ID?.trim(),
  );
}

async function getAccessToken(env: DriveEnv, forceRefresh = false): Promise<string> {
  if (!isDriveConfigured(env))
    throw new DriveError('Google Drive 媒体存储尚未配置。', 503);
  const key = `${env.GDRIVE_CLIENT_ID}:${env.GDRIVE_REFRESH_TOKEN!.slice(0, 12)}`;
  const now = Date.now();
  if (!forceRefresh && cachedToken && cachedToken.key === key && cachedToken.expiresAt > now + 60_000)
    return cachedToken.token;
  const body = new URLSearchParams({
    client_id: env.GDRIVE_CLIENT_ID!.trim(),
    client_secret: env.GDRIVE_CLIENT_SECRET!.trim(),
    refresh_token: env.GDRIVE_REFRESH_TOKEN!.trim(),
    grant_type: 'refresh_token',
  });
  let response: Response;
  try {
    response = await fetch('https://oauth2.googleapis.com/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: body.toString(),
      signal: AbortSignal.timeout(15_000),
    });
  } catch {
    throw new DriveError('连接 Google 授权服务失败，请稍后重试。', 502);
  }
  if (!response.ok) {
    cachedToken = undefined;
    throw new DriveError('Google Drive 授权失败，请检查 OAuth 凭据与刷新令牌。', 502);
  }
  const data = (await response.json()) as {
    access_token?: string;
    expires_in?: number;
  };
  if (!data.access_token)
    throw new DriveError('Google Drive 未返回有效访问令牌。', 502);
  cachedToken = {
    key,
    token: data.access_token,
    expiresAt: now + Math.max(60, Number(data.expires_in) || 3600) * 1000,
  };
  return cachedToken.token;
}

async function driveFetch(
  env: DriveEnv,
  url: string,
  init: RequestInit,
  timeoutMs = 30_000,
): Promise<Response> {
  for (let attempt = 0; attempt < 2; attempt++) {
    const token = await getAccessToken(env, attempt === 1);
    const headers = new Headers(init.headers);
    headers.set('Authorization', 'Bearer ' + token);
    let response: Response;
    try {
      response = await fetch(url, {
        ...init,
        headers,
        redirect: 'manual',
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch {
      throw new DriveError('连接 Google Drive 服务超时或失败，请稍后重试。', 502);
    }
    if (response.status === 401 && attempt === 0) {
      cachedToken = undefined;
      continue;
    }
    return response;
  }
  throw new DriveError('Google Drive 认证失败。', 502);
}

export async function uploadToDrive(
  env: DriveEnv,
  input: { name: string; mimeType: string; data: ArrayBuffer | Uint8Array },
): Promise<{ id: string; size: number; mimeType: string }> {
  if (!isDriveConfigured(env))
    throw new DriveError('Google Drive 媒体存储尚未配置。', 503);
  const bytes =
    input.data instanceof Uint8Array ? input.data : new Uint8Array(input.data);
  const start = await driveFetch(
    env,
    'https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable&fields=id,size,mimeType',
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json; charset=utf-8',
        'X-Upload-Content-Type': input.mimeType,
        'X-Upload-Content-Length': String(bytes.byteLength),
      },
      body: JSON.stringify({
        name: input.name,
        parents: [env.GDRIVE_FOLDER_ID!.trim()],
        mimeType: input.mimeType,
      }),
    },
    20_000,
  );
  if (!start.ok)
    throw new DriveError('Google Drive 初始化上传失败，请检查目录权限与配额。', 502);
  const location = start.headers.get('Location');
  if (!location)
    throw new DriveError('Google Drive 未返回上传会话地址。', 502);
  let uploadUrl: URL;
  try {
    uploadUrl = new URL(location);
    if (uploadUrl.protocol !== 'https:') throw Error();
  } catch {
    throw new DriveError('Google Drive 返回的上传地址无效。', 502);
  }
  const uploaded = await driveFetch(
    env,
    uploadUrl.toString(),
    {
      method: 'PUT',
      headers: {
        'Content-Type': input.mimeType,
        'Content-Length': String(bytes.byteLength),
      },
      body: bytes as BodyInit,
    },
    120_000,
  );
  if (!uploaded.ok)
    throw new DriveError('写入 Google Drive 失败，请稍后重试。', 502);
  const file = (await uploaded.json()) as {
    id?: string;
    size?: string | number;
    mimeType?: string;
  };
  if (!file.id)
    throw new DriveError('Google Drive 未返回文件标识。', 502);
  return {
    id: file.id,
    size: Number(file.size) || bytes.byteLength,
    mimeType: file.mimeType || input.mimeType,
  };
}

export async function streamFromDrive(
  env: DriveEnv,
  fileId: string,
  rangeHeader?: string | null,
): Promise<Response> {
  const headers = new Headers();
  if (rangeHeader) headers.set('Range', rangeHeader);
  const response = await driveFetch(
    env,
    `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(fileId)}?alt=media`,
    { method: 'GET', headers },
    30_000,
  );
  if (response.status === 404)
    throw new DriveError('媒体文件不存在或已被移除。', 404);
  if (response.status === 416)
    return new Response(null, { status: 416 });
  if (response.status !== 200 && response.status !== 206)
    throw new DriveError('从 Google Drive 读取媒体失败。', 502);
  return response;
}

export async function deleteFromDrive(
  env: DriveEnv,
  fileId: string,
): Promise<void> {
  if (!fileId || !isDriveConfigured(env)) return;
  try {
    const response = await driveFetch(
      env,
      `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(fileId)}`,
      { method: 'DELETE' },
      15_000,
    );
    if (!response.ok && response.status !== 404) {
      console.error('Google Drive delete failed', response.status);
    }
  } catch (error) {
    console.error(
      'Google Drive delete error',
      error instanceof Error ? error.message : 'unknown',
    );
  }
}
