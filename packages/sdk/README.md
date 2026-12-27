# `@zcorw/dochub-sdk`

轻量级、零运行时依赖的 DocHub JavaScript SDK，附带完整 TypeScript `.d.ts` 类型定义（ESM + CJS 双产物），基于标准 `fetch` 与 `FormData`。

## 安装

```bash
npm install @zcorw/dochub-sdk
```

## 快速使用

```js
import { DocHubClient, DocHubError } from '@zcorw/dochub-sdk';

const hub = new DocHubClient({
  baseUrl: 'https://dochub.yourdomain.com',
  projectKey: 'rokid-demo-notes',
  onTokensUpdated: (tokens) => {
    // 持久化 accessToken / refreshToken
  },
});

// 1. 眼镜端生成短码并在 PC 端输入短码选定文章
const pairing = await hub.pairing.start({ deviceName: 'Rokid Glasses' });
console.log('请在 PC 端输入短码:', pairing.shortCode);

const confirmed = await hub.pairing.waitForConfirmation(pairing.pollToken);
console.log('已绑定到:', confirmed.targetTitle);

// 2. 上传图片并追加图文笔记
const photo = await hub.media.upload({
  file: imageBytesOrBlob,
  mimeType: 'image/jpeg',
});

try {
  await hub.entries.append({
    title: '现场灵感',
    blocks: [
      { type: 'paragraph', text: '语音速记正文' },
      { type: 'image', assetId: photo.assetId, caption: '现场拍照' },
    ],
  });
} catch (err) {
  if (err instanceof DocHubError && err.isDeviceRevoked) {
    // 引导眼镜重新生成短码配对
  }
}
```
