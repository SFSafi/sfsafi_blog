# Google Drive 媒体存储配置与说明

正文图片与视频的对象存储已从原计划的 Cloudflare R2 改为站主个人 Google Drive，通过 Cloudflare Worker 代理读写（`worker/gdrive.ts`、`worker/media.ts`），元数据保存在 D1 `media_assets` 表（`migrations/0009_media_assets.sql`）。

## 架构与安全边界

- **文件私有保存**：上传至 Google Drive 专用目录 `sfsafi-blog-media` 的文件无需设为公开分享；公开链接仅暴露站内稳定路径 `/api/media/{id}` 和 `/api/media/{id}/thumb`，不泄露真实 Drive 文件 ID。
- **草稿隔离**：`GET /api/media/{id}` 在读取 Google Drive 前会校验 D1 中是否存在引用该媒体的 `published / public` 且未删除内容；草稿、归档、回收站及未绑定媒体对外统一返回 404，仅站主可在后台通过 `/api/admin/media/assets/{id}/file` 私有预览。
- **Range 流式读取**：公开与私有代理均透传 HTTP `Range` 请求头，支持视频进度跳转与移动端内联播放。
- **引用删除保护**：删除媒体前检查所有未删除内容引用，仍在引用中的媒体拒绝删除（409）。
- **图片与视频规则**：
  - 图片在浏览器自动压缩为标准档（最长边 1920px、WebP 0.8），支持高质量 / 省空间 / 原素材，默认不保留原素材；检测动图 GIF 并阻止静默压成单帧。
  - 视频若已配置 FFmpeg 转码服务，可在 `/admin/media/` 转码完成后一键保存到 Google Drive；未配置 FFmpeg 时禁止静默直传非原素材视频，仅允许站主显式选择“原素材”上传网页兼容 MP4。

## 专用目录

已在站主 Google Drive 中创建专用目录 `sfsafi-blog-media`，并在 `wrangler.jsonc` 中写入 `GDRIVE_FOLDER_ID`（非密钥变量）：

- 目录 ID：`1gdT_IEOYI2M8ua7McgzTIlPruuJlddcP`

## 在 Cloudflare Dashboard 配置 OAuth 2.0 凭据

个人 Google Drive 请使用 **OAuth 2.0 刷新令牌**（不要使用普通 Service Account，个人网盘下 Service Account 无个人存储配额）。

### 1. 创建 OAuth 客户端

1. 打开 [Google Cloud Console](https://console.cloud.google.com/)，新建或选择一个项目。
2. 在 **API 和服务 → 库** 中启用 **Google Drive API**。
3. 在 **API 和服务 → OAuth 同意屏幕** 选择 **External（外部）**，填写应用名称并将你的 Google 邮箱加入 **测试用户**（或发布为生产状态；注意未发布应用在测试模式下刷新令牌 7 天过期，建议确认发布状态或定期更新）。
4. 在 **凭据 → 创建凭据 → OAuth 客户端 ID** 选择 **Web 应用**，在“已获授权的重定向 URI”中添加：
   `https://developers.google.com/oauthplayground`
5. 记录生成的 **客户端 ID** 与 **客户端密钥**。

### 2. 获取刷新令牌（Refresh Token）

1. 打开 [Google OAuth 2.0 Playground](https://developers.google.com/oauthplayground/)。
2. 点击右上角齿轮图标，勾选 **Use your own OAuth credentials**，填入刚才的 Client ID 和 Client Secret。
3. 在左侧 Scope 列表选择 `Drive API v3` 下的最小权限：
   `https://www.googleapis.com/auth/drive.file`（或如需管理手动放入目录的文件可选 `https://www.googleapis.com/auth/drive`）。
4. 点击 **Authorize APIs**，使用拥有 `sfsafi-blog-media` 目录的 Google 账号授权。
5. 点击 **Exchange authorization code for tokens**，复制 `refresh_token`。

### 3. 写入 Cloudflare Worker Secrets

在 Cloudflare Dashboard → **Workers & Pages → sfsafi-blog → Settings → Variables and Secrets** 中新增以下 **Secret**（切勿提交到 Git）：

| 变量名 | 类型 | 说明 |
| --- | --- | --- |
| `GDRIVE_CLIENT_ID` | Secret | OAuth 2.0 客户端 ID |
| `GDRIVE_CLIENT_SECRET` | Secret | OAuth 2.0 客户端密钥 |
| `GDRIVE_REFRESH_TOKEN` | Secret | OAuth 2.0 刷新令牌 |
| `GDRIVE_FOLDER_ID` | Text（已在 `wrangler.jsonc` 配置） | `1gdT_IEOYI2M8ua7McgzTIlPruuJlddcP` |

配置完成并重新部署后，进入 `/admin/media/` 或 `/admin/write/`，页面显示“Google Drive 已连接”即可开始上传和在文章中挂载媒体。
