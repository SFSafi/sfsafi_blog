import { test, expect } from '@playwright/test';
import { Miniflare } from 'miniflare';
import { generateKeyPair, exportJWK, SignJWT } from 'jose';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';

test('视频代理：站主签名、同源、大小、服务密钥与私有 Range', async () => {
  const pair = await generateKeyPair('RS256', { extractable: true });
  const jwk = await exportJWK(pair.publicKey);
  jwk.kid = 'media-key';
  const secret = 'fixture-only-' + 'x'.repeat(32);
  const calls: string[] = [];
  const outbound = async (request: any) => {
    const url = new URL(request.url);
    if (url.hostname === 'media-test.cloudflareaccess.com')
      return new Response(JSON.stringify({ keys: [jwk] }));
    expect(url.hostname).toBe('transcode.test');
    expect(request.headers.get('Authorization')).toBe('Bearer ' + secret);
    calls.push(url.pathname);
    if (url.pathname === '/health')
      return new Response(JSON.stringify({ ok: true }));
    if (request.method === 'POST') {
      expect(url.search).toBe('?preset=standard&keepOriginal=false');
      expect(await request.text()).toBe('fixture');
      expect(request.headers.get('Content-Length')).toBe('7');
      return new Response(
        JSON.stringify({
          id: '11111111-1111-4111-8111-111111111111',
          status: 'queued',
        }),
        { status: 202 },
      );
    }
    expect(request.headers.get('Range')).toBe('bytes=0-2');
    return new Response('abc', {
      status: 206,
      headers: { 'Content-Type': 'video/mp4', 'Content-Range': 'bytes 0-2/99' },
    });
  };
  const sign = (email: string) =>
    new SignJWT({ email })
      .setProtectedHeader({ alg: 'RS256', kid: jwk.kid })
      .setIssuer('https://media-test.cloudflareaccess.com')
      .setAudience('media-aud')
      .setSubject(email)
      .setIssuedAt()
      .setExpirationTime('1h')
      .sign(pair.privateKey);
  const token = await sign('owner@example.com');
  const mf = new Miniflare({
    script: readFileSync('/tmp/sfsafi-worker-bundle/index.js', 'utf8'),
    modules: true,
    compatibilityDate: '2026-06-01',
    outboundService: outbound,
    bindings: {
      ACCESS_TEAM_DOMAIN: 'media-test.cloudflareaccess.com',
      ACCESS_AUD: 'media-aud',
      OWNER_EMAIL: 'owner@example.com',
      TRANSCODER_URL: 'https://transcode.test',
      TRANSCODER_TOKEN: secret,
    },
  });
  const base = 'https://blog.test/api/admin/media';
  const auth = { 'Cf-Access-Jwt-Assertion': token };
  try {
    expect((await mf.dispatchFetch(base + '/health')).status).toBe(401);
    expect(
      (
        await mf.dispatchFetch(base + '/health', {
          headers: {
            'Cf-Access-Jwt-Assertion': await sign('other@example.com'),
          },
        })
      ).status,
    ).toBe(403);
    expect(
      (await mf.dispatchFetch(base + '/health', { headers: auth })).status,
    ).toBe(200);
    expect(
      (
        await mf.dispatchFetch(base + '/jobs', {
          method: 'POST',
          body: 'fixture',
          headers: auth,
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await mf.dispatchFetch(base + '/jobs?preset=bogus', {
          method: 'POST',
          body: 'fixture',
          headers: { ...auth, Origin: 'https://blog.test' },
        })
      ).status,
    ).toBe(400);
    const response = await mf.dispatchFetch(base + '/jobs', {
      method: 'POST',
      body: 'fixture',
      headers: { ...auth, Origin: 'https://blog.test', 'Content-Length': '7' },
    });
    expect(response.status).toBe(202);
    const range = await mf.dispatchFetch(
      base + '/jobs/11111111-1111-4111-8111-111111111111/playback',
      { headers: { ...auth, Range: 'bytes=0-2' } },
    );
    expect(range.status).toBe(206);
    expect(await range.text()).toBe('abc');
    expect(range.headers.get('Content-Range')).toBe('bytes 0-2/99');
    expect(range.headers.get('Cache-Control')).toContain('private');
    expect(calls).toHaveLength(3);
  } finally {
    await mf.dispose();
  }
});

test('Google Drive 媒体存储：上传校验、草稿隔离、Range 读取与引用删除保护', async () => {
  const pair = await generateKeyPair('RS256', { extractable: true });
  const jwk = await exportJWK(pair.publicKey);
  jwk.kid = 'drive-key';
  const stored = new Map<string, { bytes: Uint8Array; mime: string }>();
  let nextFile = 1;
  const deletedIds: string[] = [];

  const outbound = async (request: any) => {
    const url = new URL(request.url);
    if (url.hostname === 'drive-test.cloudflareaccess.com')
      return new Response(JSON.stringify({ keys: [jwk] }));
    if (url.hostname === 'oauth2.googleapis.com' && url.pathname === '/token')
      return new Response(
        JSON.stringify({ access_token: 'mock-drive-token', expires_in: 3600 }),
        { headers: { 'Content-Type': 'application/json' } },
      );
    expect(request.headers.get('Authorization')).toBe('Bearer mock-drive-token');
    if (
      url.hostname === 'www.googleapis.com' &&
      url.pathname === '/upload/drive/v3/files' &&
      request.method === 'POST'
    ) {
      const meta = await request.json();
      expect(meta.parents).toEqual(['folder-123']);
      const id = `gdrive-file-${nextFile++}`;
      return new Response(null, {
        status: 200,
        headers: {
          Location: `https://www.googleapis.com/upload/drive/v3/session/${id}`,
        },
      });
    }
    const sessionMatch = url.pathname.match(
      /^\/upload\/drive\/v3\/session\/(.+)$/,
    );
    if (sessionMatch && request.method === 'PUT') {
      const id = sessionMatch[1];
      const bytes = new Uint8Array(await request.arrayBuffer());
      const mime = request.headers.get('Content-Type') || 'application/octet-stream';
      stored.set(id, { bytes, mime });
      return new Response(
        JSON.stringify({ id, size: String(bytes.byteLength), mimeType: mime }),
        { headers: { 'Content-Type': 'application/json' } },
      );
    }
    const fileMatch = url.pathname.match(/^\/drive\/v3\/files\/([^/]+)$/);
    if (fileMatch && request.method === 'GET') {
      const entry = stored.get(fileMatch[1]);
      if (!entry) return new Response('Not found', { status: 404 });
      const range = request.headers.get('Range');
      if (range === 'bytes=0-3') {
        return new Response(entry.bytes.slice(0, 4) as BodyInit, {
          status: 206,
          headers: {
            'Content-Type': entry.mime,
            'Content-Range': `bytes 0-3/${entry.bytes.byteLength}`,
            'Content-Length': '4',
          },
        });
      }
      return new Response(entry.bytes as BodyInit, {
        status: 200,
        headers: {
          'Content-Type': entry.mime,
          'Content-Length': String(entry.bytes.byteLength),
        },
      });
    }
    if (fileMatch && request.method === 'DELETE') {
      deletedIds.push(fileMatch[1]);
      stored.delete(fileMatch[1]);
      return new Response(null, { status: 204 });
    }
    return new Response('Unexpected outbound: ' + url.toString(), {
      status: 500,
    });
  };

  const sign = (email: string) =>
    new SignJWT({ email })
      .setProtectedHeader({ alg: 'RS256', kid: jwk.kid })
      .setIssuer('https://drive-test.cloudflareaccess.com')
      .setAudience('drive-aud')
      .setSubject(email)
      .setIssuedAt()
      .setExpirationTime('1h')
      .sign(pair.privateKey);
  const token = await sign('owner@example.com');
  const mf = new Miniflare({
    script: readFileSync('/tmp/sfsafi-worker-bundle/index.js', 'utf8'),
    modules: true,
    compatibilityDate: '2026-06-01',
    d1Databases: { DB: 'test-drive-db' },
    outboundService: outbound,
    bindings: {
      ACCESS_TEAM_DOMAIN: 'drive-test.cloudflareaccess.com',
      ACCESS_AUD: 'drive-aud',
      OWNER_EMAIL: 'owner@example.com',
      GDRIVE_CLIENT_ID: 'client-id',
      GDRIVE_CLIENT_SECRET: 'client-secret',
      GDRIVE_REFRESH_TOKEN: 'refresh-token',
      GDRIVE_FOLDER_ID: 'folder-123',
    },
  });

  const auth = {
    'Cf-Access-Jwt-Assertion': token,
    Origin: 'https://blog.test',
  };
  // Minimal valid PNG header + payload (20 bytes)
  const pngBytes = new Uint8Array([
    0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d,
    0x49, 0x48, 0x44, 0x52, 0x01, 0x02, 0x03, 0x04,
  ]);
  const expectedSha = createHash('sha256').update(pngBytes).digest('hex');

  const postForm = async (form: FormData) => {
    const req = new Request('https://blog.test/api/admin/media/assets', {
      method: 'POST',
      body: form,
    });
    return mf.dispatchFetch('https://blog.test/api/admin/media/assets', {
      method: 'POST',
      headers: { ...auth, 'Content-Type': req.headers.get('Content-Type')! },
      body: await req.arrayBuffer(),
    });
  };
  try {
    // Storage status reports Google Drive configured
    const st = await mf.dispatchFetch(
      'https://blog.test/api/admin/media/storage',
      { headers: auth },
    );
    expect(st.status).toBe(200);
    expect(((await st.json()) as any).driveConfigured).toBe(true);

    // Reject SVG upload
    const svgForm = new FormData();
    svgForm.set('kind', 'image');
    svgForm.set('preset', 'original');
    svgForm.set('width', '100');
    svgForm.set('height', '100');
    svgForm.set('file', new File(['<svg></svg>'], 'bad.svg', { type: 'image/svg+xml' }));
    expect(
      (
        await postForm(svgForm)
      ).status,
    ).toBe(400);

    // Reject non-original direct video upload without FFmpeg
    const vidForm = new FormData();
    vidForm.set('kind', 'video');
    vidForm.set('preset', 'standard');
    vidForm.set('width', '1280');
    vidForm.set('height', '720');
    vidForm.set(
      'file',
      new File([new Uint8Array([0, 0, 0, 20, 0x66, 0x74, 0x79, 0x70, 0, 0, 0, 0])], 'clip.mp4'),
    );
    expect(
      (
        await postForm(vidForm)
      ).status,
    ).toBe(400);

    // Upload valid PNG with original preset + thumbnail
    const okForm = new FormData();
    okForm.set('kind', 'image');
    okForm.set('preset', 'original');
    okForm.set('keepOriginal', 'true');
    okForm.set('alt', '测试照片');
    okForm.set('width', '800');
    okForm.set('height', '600');
    okForm.set('file', new File([pngBytes], 'photo.png', { type: 'image/png' }));
    okForm.set('thumb', new File([pngBytes], 'thumb.png', { type: 'image/png' }));
    const upRes = await postForm(okForm);
    expect(upRes.status).toBe(201);
    const asset = (await upRes.json()) as any;
    expect(asset.id).toMatch(/^media-/);
    expect(asset.originalSha256).toBe(expectedSha);

    // Unattached / draft media MUST return 404 publicly, 200 for owner preview
    expect(
      (await mf.dispatchFetch(`https://blog.test/api/media/${asset.id}`)).status,
    ).toBe(404);
    expect(
      (
        await mf.dispatchFetch(
          `https://blog.test/api/admin/media/assets/${asset.id}/file`,
          { headers: auth },
        )
      ).status,
    ).toBe(200);

    // Attach to a draft post -> still 404 publicly
    const postId = 'post-11111111-1111-4111-8111-111111111111';
    const saveDraft = await mf.dispatchFetch(
      'https://blog.test/api/admin/posts',
      {
        method: 'POST',
        headers: { ...auth, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          id: postId,
          revision: 0,
          kind: 'note',
          title: '',
          body: '带 Google Drive 图片的动态',
          excerpt: '',
          tags: ['摄影'],
          location: '',
          pinned: false,
          media: [{ id: asset.id, alt: '测试照片' }],
        }),
      },
    );
    expect(saveDraft.status).toBe(200);
    const draft = (await saveDraft.json()) as any;
    expect(draft.media).toHaveLength(1);
    expect(
      (await mf.dispatchFetch(`https://blog.test/api/media/${asset.id}`)).status,
    ).toBe(404);

    // Cannot delete while referenced by a draft post
    expect(
      (
        await mf.dispatchFetch(
          `https://blog.test/api/admin/media/assets/${asset.id}`,
          { method: 'DELETE', headers: auth },
        )
      ).status,
    ).toBe(409);

    // Publish post -> public media & Range streaming now work
    const pub = await mf.dispatchFetch(
      `https://blog.test/api/admin/posts/${postId}/publish`,
      {
        method: 'POST',
        headers: { ...auth, 'Content-Type': 'application/json' },
        body: JSON.stringify({ revision: draft.revision }),
      },
    );
    expect(pub.status).toBe(200);
    const publishedPost = (await pub.json()) as any;

    const pubMedia = await mf.dispatchFetch(
      `https://blog.test/api/media/${asset.id}`,
      { headers: { Range: 'bytes=0-3' } },
    );
    expect(pubMedia.status).toBe(206);
    expect(pubMedia.headers.get('Content-Range')).toBe('bytes 0-3/20');
    expect(pubMedia.headers.get('Cache-Control')).toContain('public');

    const pubThumb = await mf.dispatchFetch(
      `https://blog.test/api/media/${asset.id}/thumb`,
    );
    expect(pubThumb.status).toBe(200);

    // Withdraw post -> public media immediately returns 404 again
    const withdrawn = await mf.dispatchFetch(
      `https://blog.test/api/admin/posts/${postId}/withdraw`,
      {
        method: 'POST',
        headers: { ...auth, 'Content-Type': 'application/json' },
        body: JSON.stringify({ revision: publishedPost.revision }),
      },
    );
    expect(withdrawn.status).toBe(200);
    const withdrawnPost = (await withdrawn.json()) as any;
    expect(
      (await mf.dispatchFetch(`https://blog.test/api/media/${asset.id}`)).status,
    ).toBe(404);

    // Detach media from post -> deletion succeeds and deletes Drive files
    const detached = await mf.dispatchFetch(
      'https://blog.test/api/admin/posts',
      {
        method: 'POST',
        headers: { ...auth, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          id: postId,
          revision: withdrawnPost.revision,
          kind: 'note',
          title: '',
          body: '移除图片后的动态',
          excerpt: '',
          tags: ['摄影'],
          location: '',
          pinned: false,
          media: [],
        }),
      },
    );
    expect(detached.status).toBe(200);

    const del = await mf.dispatchFetch(
      `https://blog.test/api/admin/media/assets/${asset.id}`,
      { method: 'DELETE', headers: auth },
    );
    expect(del.status).toBe(200);
    expect(deletedIds.length).toBeGreaterThanOrEqual(2);
  } finally {
    await mf.dispose();
  }
});

test('转码页面：未配置锁定、默认档位、自动上传、结果与刷新恢复', async ({
  page,
}) => {
  await page.route('**/api/admin/media/**', async (route) => {
    const url = new URL(route.request().url());
    if (url.pathname.endsWith('/storage'))
      return route.fulfill({
        json: {
          provider: 'google-drive',
          driveConfigured: false,
          transcoderConfigured: false,
          limits: { imageBytes: 20971520, videoBytes: 67108864, thumbBytes: 2097152 },
        },
      });
    if (url.pathname.endsWith('/health'))
      return route.fulfill({
        status: 503,
        json: { error: 'FFmpeg 服务尚未部署或配置，视频上传暂不可用。' },
      });
    return route.fulfill({ status: 404 });
  });
  await page.goto('/admin/media/');
  await expect(page.locator('#media-status')).toContainText('尚未部署');
  await expect(page.locator('#media-form input[type=file]')).toBeDisabled();
  await page.unrouteAll({ behavior: 'wait' });
  let uploaded = false;
  await page.route('**/api/admin/media/**', async (route) => {
    const url = new URL(route.request().url());
    if (url.pathname.endsWith('/storage'))
      return route.fulfill({
        json: {
          provider: 'google-drive',
          driveConfigured: false,
          transcoderConfigured: true,
          limits: { imageBytes: 20971520, videoBytes: 67108864, thumbBytes: 2097152 },
        },
      });
    if (url.pathname.endsWith('/health'))
      return route.fulfill({ json: { ok: true } });
    if (route.request().method() === 'POST') {
      expect(url.searchParams.get('preset')).toBe('standard');
      expect(url.searchParams.get('keepOriginal')).toBe('false');
      expect(route.request().postDataBuffer()?.toString()).toBe(
        'video fixture',
      );
      uploaded = true;
      return route.fulfill({
        status: 202,
        json: { id: '11111111-1111-4111-8111-111111111111' },
      });
    }
    if (url.pathname.endsWith('/playback') || url.pathname.endsWith('/poster'))
      return route.fulfill({ status: 404 });
    return route.fulfill({
      json: {
        status: 'ready',
        result: {
          input: { bytes: 200000 },
          output: { bytes: 100000, width: 1280, height: 720, duration: 10 },
          savedRatio: 0.5,
          storedBytes: 101000,
          originalRetained: false,
        },
      },
    });
  });
  await page.reload();
  await expect(page.locator('#media-form input[type=file]')).toBeEnabled();
  await expect(page.locator('#media-form input[type=checkbox]')).not.toBeChecked();
  await page.locator('#media-form input[type=file]').setInputFiles({
    name: 'test.mp4',
    mimeType: 'video/mp4',
    buffer: Buffer.from('video fixture'),
  });
  await expect(page.locator('#media-status')).toContainText('处理完成');
  expect(uploaded).toBe(true);
  await expect(page.locator('#media-result video')).toHaveAttribute(
    'src',
    /\/playback$/,
  );
  await page.reload();
  await expect(page.locator('#media-status')).toContainText('处理完成');
  await page.unrouteAll({ behavior: 'wait' });
});
