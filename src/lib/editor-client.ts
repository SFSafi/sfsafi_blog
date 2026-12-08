import type { Media, Post } from './content';
import { adminRequest } from './admin-request';
import {
  formatBytes,
  prepareImageForUpload,
  prepareOriginalVideoForUpload,
  uploadPreparedMedia,
  type MediaPreset,
  type StorageStatus,
  type UploadedDriveAsset,
} from './drive-media-client';

const form = document.querySelector<HTMLFormElement>('#editor-form')!,
  fieldset = form.querySelector<HTMLFieldSetElement>('fieldset')!,
  status = document.querySelector<HTMLElement>('#editor-status')!;
const publish = document.querySelector<HTMLButtonElement>('#editor-publish')!,
  withdraw = document.querySelector<HTMLButtonElement>('#editor-withdraw')!,
  live = document.querySelector<HTMLAnchorElement>('#editor-live-link')!,
  preview = document.querySelector<HTMLElement>('#editor-preview-panel')!;
const archive = document.querySelector<HTMLButtonElement>('#editor-archive')!;
const mediaStatus = document.querySelector<HTMLElement>('#editor-media-status');
const mediaPreset = document.querySelector<HTMLSelectElement>(
  '#editor-media-preset',
);
const mediaKeep =
  document.querySelector<HTMLInputElement>('#editor-media-keep');
const mediaFile =
  document.querySelector<HTMLInputElement>('#editor-media-file');
const mediaPick =
  document.querySelector<HTMLButtonElement>('#editor-media-pick');
const mediaProgress = document.querySelector<HTMLProgressElement>(
  '#editor-media-progress',
);
const mediaPicker = document.querySelector<HTMLElement>('#editor-media-picker');
const mediaList = document.querySelector<HTMLElement>('#editor-media-list');

let id =
    new URLSearchParams(location.search).get('id') ||
    'post-' + crypto.randomUUID(),
  revision = 0,
  dirty = false,
  current: Post | undefined,
  busy = false,
  driveReady = false;

interface AttachedMedia {
  id: string;
  kind: 'image' | 'video';
  alt: string;
  thumbUrl: string;
  width: number;
  height: number;
  byteSize: number;
}

let attachedMedia: AttachedMedia[] = [];

const field = (name: string) =>
  form.elements.namedItem(name) as HTMLInputElement;
const request = adminRequest;

function mediaThumbForAdmin(m: Media): string {
  if (m.id.startsWith('media-'))
    return `/api/admin/media/assets/${m.id}/${m.thumbnailKey ? 'thumb' : 'file'}`;
  return m.thumbnailKey || m.storageKey;
}

function renderAttachedMedia() {
  if (!mediaList) return;
  if (!attachedMedia.length) {
    mediaList.replaceChildren();
    return;
  }
  mediaList.replaceChildren(
    ...attachedMedia.map((item, idx) => {
      const row = document.createElement('div');
      row.className = 'editor-media-item';
      const thumb = document.createElement('img');
      thumb.src = item.thumbUrl;
      thumb.alt = item.alt || '';
      const info = document.createElement('div');
      info.className = 'editor-media-info';
      const label = document.createElement('small');
      label.textContent = `${item.kind === 'video' ? '视频' : '图片'} · ${item.width}×${item.height} · ${formatBytes(item.byteSize)}`;
      const altInput = document.createElement('input');
      altInput.value = item.alt;
      altInput.maxLength = 300;
      altInput.placeholder = '替代文字（alt）';
      altInput.disabled = Boolean(current?.deletedAt);
      altInput.addEventListener('input', () => {
        item.alt = altInput.value;
        dirty = true;
      });
      info.append(label, altInput);
      const actions = document.createElement('div');
      actions.className = 'admin-post-actions';
      if (idx > 0) {
        const up = document.createElement('button');
        up.type = 'button';
        up.textContent = '↑';
        up.disabled = Boolean(current?.deletedAt);
        up.addEventListener('click', () => {
          [attachedMedia[idx - 1], attachedMedia[idx]] = [
            attachedMedia[idx],
            attachedMedia[idx - 1],
          ];
          dirty = true;
          renderAttachedMedia();
        });
        actions.append(up);
      }
      const remove = document.createElement('button');
      remove.type = 'button';
      remove.className = 'danger';
      remove.textContent = '移除';
      remove.disabled = Boolean(current?.deletedAt);
      remove.addEventListener('click', () => {
        attachedMedia.splice(idx, 1);
        dirty = true;
        renderAttachedMedia();
      });
      actions.append(remove);
      row.append(thumb, info, actions);
      return row;
    }),
  );
}

function attachAsset(asset: UploadedDriveAsset) {
  if (attachedMedia.length >= 9) {
    if (mediaStatus) mediaStatus.textContent = '每条内容最多附带 9 个媒体文件。';
    return;
  }
  if (attachedMedia.some((m) => m.id === asset.id)) return;
  attachedMedia.push({
    id: asset.id,
    kind: asset.kind,
    alt: asset.alt || '',
    thumbUrl: asset.thumbPreviewUrl,
    width: asset.width,
    height: asset.height,
    byteSize: asset.byteSize,
  });
  dirty = true;
  renderAttachedMedia();
}

function loaded(post: Post) {
  current = post;
  for (const input of form.querySelectorAll<
    HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement
  >('input,textarea,select'))
    input.disabled = Boolean(post.deletedAt);
  if (mediaFile) mediaFile.disabled = Boolean(post.deletedAt) || !driveReady;
  if (mediaPick) mediaPick.disabled = Boolean(post.deletedAt) || !driveReady;
  form.querySelector<HTMLButtonElement>('[type=submit]')!.disabled = Boolean(
    post.deletedAt,
  );
  document.querySelector<HTMLButtonElement>('#editor-preview')!.disabled =
    Boolean(post.deletedAt);
  document.querySelector<HTMLButtonElement>('#editor-delete')!.hidden = Boolean(
    post.deletedAt,
  );
  document.querySelector<HTMLButtonElement>('#editor-restore')!.hidden =
    !post.deletedAt;
  id = post.id;
  revision = post.revision;
  for (const name of ['kind', 'title', 'body', 'excerpt'])
    field(name).value = String(post[name as keyof Post] || '');
  field('tags').value = post.tags.join(', ');
  field('location').value = post.location?.label || '';
  field('pinned').checked = post.pinned;
  attachedMedia = (post.media || []).map((m) => ({
    id: m.id,
    kind: m.kind,
    alt: m.alt || '',
    thumbUrl: mediaThumbForAdmin(m),
    width: m.width,
    height: m.height,
    byteSize: m.byteSize,
  }));
  renderAttachedMedia();
  archive.hidden = post.status === 'archived';
  publish.disabled = Boolean(post.deletedAt);
  publish.textContent = post.status === 'published' ? '已发布' : '发布';
  withdraw.hidden = post.status !== 'published' || Boolean(post.deletedAt);
  live.hidden = post.status !== 'published';
  live.href = post.canonicalPath;
  dirty = false;
  history.replaceState(null, '', '?id=' + encodeURIComponent(id));
}

function payload() {
  return {
    id,
    revision,
    kind: field('kind').value,
    title: field('title').value,
    body: field('body').value,
    excerpt: field('excerpt').value,
    tags: field('tags')
      .value.split(/[,，]/)
      .map((t) => t.trim())
      .filter(Boolean),
    location: field('location').value,
    pinned: field('pinned').checked,
    media: attachedMedia.map((m) => ({ id: m.id, alt: m.alt })),
  };
}

async function run(action: () => Promise<void>) {
  if (busy) return;
  busy = true;
  fieldset.disabled = true;
  try {
    await action();
  } catch (error) {
    status.textContent =
      error instanceof Error ? error.message : '操作失败，请重试。';
  } finally {
    fieldset.disabled = false;
    busy = false;
  }
}

if (mediaPreset && mediaKeep) {
  mediaPreset.addEventListener('change', () => {
    mediaKeep.disabled = mediaPreset.value === 'original';
    if (mediaKeep.disabled) mediaKeep.checked = true;
  });
}

if (mediaFile && mediaPreset && mediaKeep && mediaStatus && mediaProgress) {
  mediaFile.addEventListener('change', async () => {
    const file = mediaFile.files?.[0];
    if (!file) return;
    const selectedPreset = mediaPreset.value as MediaPreset;
    const keepOrig = selectedPreset === 'original' || mediaKeep.checked;
    const isVideo =
      file.type.startsWith('video/') || file.name.toLowerCase().endsWith('.mp4');
    mediaFile.disabled = true;
    mediaProgress.hidden = false;
    mediaProgress.value = 0;
    try {
      let prepared;
      if (isVideo) {
        if (selectedPreset !== 'original')
          throw Error(
            '非原素材视频需在“媒体与转码”页经 FFmpeg 处理；直传兼容 MP4 请先选择“原素材”。',
          );
        mediaStatus.textContent = `正在校验 MP4（${formatBytes(file.size)}）…`;
        prepared = await prepareOriginalVideoForUpload(file);
      } else {
        mediaStatus.textContent = `正在自动压缩图片（${formatBytes(file.size)}）…`;
        prepared = await prepareImageForUpload(file, selectedPreset, keepOrig);
      }
      mediaStatus.textContent = `正在上传到 Google Drive（${formatBytes(prepared.outputBytes)}）…`;
      const task = uploadPreparedMedia(prepared, '', (pct) => {
        mediaProgress.value = pct;
      });
      const uploaded = await task.promise;
      attachAsset(uploaded);
      mediaFile.value = '';
      mediaStatus.textContent =
        `已上传并附带到当前内容（${formatBytes(uploaded.byteSize)}）。保存草稿或发布后生效。` +
        (prepared.warning ? ` ${prepared.warning}` : '');
    } catch (error) {
      mediaStatus.textContent =
        error instanceof Error ? error.message : '媒体上传失败，请重试。';
    } finally {
      mediaProgress.hidden = true;
      mediaFile.disabled = Boolean(current?.deletedAt) || !driveReady;
    }
  });
}

if (mediaPick && mediaPicker && mediaStatus) {
  mediaPick.addEventListener('click', async () => {
    if (!mediaPicker.hidden) {
      mediaPicker.hidden = true;
      return;
    }
    try {
      const data = (await request('/api/admin/media/assets')) as {
        items: UploadedDriveAsset[];
      };
      mediaPicker.hidden = false;
      if (!data.items.length) {
        mediaPicker.innerHTML =
          '<p class="muted">Google Drive 媒体库暂无文件，可直接选择上方文件上传。</p>';
        return;
      }
      mediaPicker.replaceChildren(
        ...data.items.map((item) => {
          const btn = document.createElement('button');
          btn.type = 'button';
          btn.className = 'media-asset-card';
          const img = document.createElement('img');
          img.src = item.thumbPreviewUrl;
          img.alt = item.alt || item.kind;
          img.loading = 'lazy';
          const cap = document.createElement('small');
          cap.textContent = `${item.kind === 'video' ? '视频' : '图片'} · ${formatBytes(item.byteSize)}`;
          btn.append(img, cap);
          btn.addEventListener('click', () => {
            attachAsset(item);
            mediaPicker.hidden = true;
            mediaStatus.textContent = '已从 Google Drive 媒体库附带，保存后生效。';
          });
          return btn;
        }),
      );
    } catch (error) {
      mediaStatus.textContent =
        error instanceof Error ? error.message : '读取媒体库失败。';
    }
  });
}

form.addEventListener('input', () => {
  dirty = true;
});
form.addEventListener('submit', (event) => {
  event.preventDefault();
  void run(async () => {
    status.textContent = '正在保存…';
    loaded(await request('/api/admin/posts', payload()));
    status.textContent =
      current?.status === 'published'
        ? '已保存，该版本已上线。'
        : current?.status === 'archived'
          ? '归档内容已保存。'
          : '草稿已保存。';
  });
});
publish.addEventListener('click', () => {
  void run(async () => {
    if (!revision || dirty)
      loaded(await request('/api/admin/posts', payload()));
    if (current?.status === 'published') {
      status.textContent = '该内容已发布；修改后保存即可更新。';
      return;
    }
    status.textContent = '正在发布…';
    loaded(await request('/api/admin/posts/' + id + '/publish', { revision }));
    status.textContent = '发布成功，该版本已上线。';
  });
});
withdraw.addEventListener('click', () => {
  if (!confirm('撤回后读者无法查看该内容，确认撤回为草稿？')) return;
  void run(async () => {
    if (dirty) throw Error('请先保存当前修改。');
    loaded(await request('/api/admin/posts/' + id + '/withdraw', { revision }));
    status.textContent = '已撤回为草稿，公开链接不再展示正文。';
  });
});
document.querySelector('#editor-preview')!.addEventListener('click', () => {
  void run(async () => {
    const data = await request('/api/admin/preview', {
      body: field('body').value,
    });
    preview.innerHTML = data.html;
    preview.hidden = false;
    status.textContent = '正文预览，尚未保存本次修改。';
  });
});
window.addEventListener('beforeunload', (event) => {
  if (dirty) {
    event.preventDefault();
  }
});
(async () => {
  try {
    await request('/api/admin/posts');
    try {
      const storage = (await request(
        '/api/admin/media/storage',
      )) as StorageStatus;
      driveReady = storage.driveConfigured;
      if (mediaStatus)
        mediaStatus.textContent = driveReady
          ? 'Google Drive 已连接：选择图片将自动压缩并上传。'
          : 'Google Drive 媒体存储尚未配置 OAuth 凭据，暂不可上传（详见 docs/google-drive-storage.md）。';
    } catch {
      driveReady = false;
      if (mediaStatus) mediaStatus.textContent = '暂时无法检查媒体存储状态。';
    }
    if (new URLSearchParams(location.search).has('id'))
      loaded(await request('/api/admin/posts/' + encodeURIComponent(id)));
    fieldset.disabled = false;
    if (mediaFile) mediaFile.disabled = Boolean(current?.deletedAt) || !driveReady;
    if (mediaPick) mediaPick.disabled = Boolean(current?.deletedAt) || !driveReady;
    publish.disabled = Boolean(current?.deletedAt);
    status.textContent = revision
      ? current?.deletedAt
        ? '内容在回收站，可以查看或恢复为草稿。'
        : current?.status === 'published'
          ? '已载入已发布内容；保存修改会立即更新公开页面。'
          : '已载入内容。'
      : '身份已确认，可以开始写文。';
  } catch (error) {
    status.textContent =
      error instanceof Error ? error.message : '登录验证失败。';
  }
})();

archive.addEventListener('click', () => {
  if (!confirm('归档后内容不会公开；保存的文字仍保留，确认归档？')) return;
  void run(async () => {
    if (dirty) throw Error('请先保存当前修改。');
    loaded(await request('/api/admin/posts/' + id + '/archive', { revision }));
    status.textContent = '内容已归档，文字仍保留。';
  });
});

document.querySelector('#editor-delete')!.addEventListener('click', () => {
  if (
    !confirm(
      '删除后移入回收站，公开页面不再可读，可以恢复为草稿。未保存修改不会保留。确认删除？',
    )
  )
    return;
  void run(async () => {
    if (!revision) throw Error('请先保存内容。');
    loaded(
      await request('/api/admin/posts/' + id + '/delete', {
        revision,
        confirm: true,
      }),
    );
    status.textContent = '已移入回收站，请恢复后再编辑或发布。';
  });
});
document.querySelector('#editor-restore')!.addEventListener(
  'click',
  () =>
    void run(async () => {
      loaded(
        await request('/api/admin/posts/' + id + '/restore', { revision }),
      );
      status.textContent = '已恢复为草稿，需要重新发布才能公开。';
    }),
);
