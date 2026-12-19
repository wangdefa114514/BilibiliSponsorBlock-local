<p align="center">
  <img src="public/icons/LogoSponsorBlocker.svg" width="160" height="160" alt="Logo">
  <br/>
  <sub>Logo by <a href="https://github.com/munadikieh">@munadikieh</a>, modified by Yaodong</sub>
</p>

<h1 align="center">小电视空降助手 · 本地版</h1>

<p align="center">自动跳过 B 站视频里的广告片段，不依赖任何服务器。</p>

本项目基于 [小电视空降助手（BilibiliSponsorBlock）](https://github.com/hanydd/BilibiliSponsorBlock) 修改。原项目已于 2026-12-04 停止维护，官方服务端也已关闭，原版插件无法再获取片段数据。本版本把数据和识别都放到本地完成。

## 功能

- **本地片段数据库**：内置停服前的社区标注数据（2026-11-22 归档，约 31 万个视频、41 万个片段）。查询直接读扩展内的文件，不联网。
- **AI 广告识别**：本地数据库里没有标注的视频（比如停服后发布的视频），会自动识别：
  - **免费信号**：UP 主标注的广告章节、简介里“05:30 恰饭”这类时间戳。
  - **大模型读字幕**（可选）：把视频字幕发给你配置的大模型，识别推广、自我推广、求三连等片段，并对齐到字幕边界。支持任意 OpenAI 兼容接口：DeepSeek、通义千问、Kimi、智谱、OpenAI、本地 Ollama 等。
  - 识别结果按视频缓存在本机，同一个视频不会重复调用。
- **原有体验保留**：自动跳过或静音、进度条片段标记、跳过提示、分类设置等。

识别效果参考（`deepseek-v4-flash`，从归档里随机抽 30 个人工标注过广告的视频，其中 26 个有字幕）：

| 指标 | 结果 |
|---|---|
| 人工标注的广告被找到 | 26 / 26 |
| 识别出的推广段与人工标注重合 | 26 / 30 |
| 边界平均误差 | 起点 3.9 秒，终点 0.6 秒 |
| 平均每个视频耗时 | 8.6 秒 |

**不支持**：提交片段、投票等依赖服务器的功能。

## 安装

需要 Node.js 20+ 和 Python 3.8+。目前只在 Chrome 上测试过。

```bash
cp config.json.example config.json
npm ci
python3 scripts/build-localdb.py   # 下载数据库归档、校验 SHA-256，生成 public/localdb/（约 80 MB）
npm run build:chrome               # 构建输出到 dist/
```

然后在 Chrome 打开 `chrome://extensions`，开启“开发者模式”，点“加载已解压的扩展程序”，选择 `dist/` 目录。

如果装过商店版“小电视空降助手”，请先停用它，避免两份插件同时运行。

## 配置 AI 识别

1. 打开扩展的选项页，左侧点 **“AI 广告识别”**。
2. 选择服务商预设，或手动填写 API 地址和模型名，再填写 API Key。
3. 勾选“用大模型分析字幕”，点保存。Chrome 会请求访问该 API 地址的权限，选择允许。

API Key 只保存在本机（`chrome.storage.local`），只发送给你配置的 API 地址。不填 Key 时，只使用免费信号识别。

设置页里还有：

- **单个视频测试**：输入视频链接，查看识别结果。
- **准确率评估**：从归档的人工标注视频里抽样识别，对比人工标注结果。

## 开发

```bash
npm run lint
npx jest
```

数据库生成脚本是 `scripts/build-localdb.py`，AI 识别代码在 `src/ai/`。

## 致谢与许可

- 代码采用 [GPL-3.0](LICENSE) 许可，沿用上游项目。
- 上游项目：[hanydd/BilibiliSponsorBlock](https://github.com/hanydd/BilibiliSponsorBlock)，移植自 [ajayyy/SponsorBlock](https://github.com/ajayyy/SponsorBlock)。
- 片段数据来自原项目公开的数据库归档 <https://bsbsb-archive.pages.dev/>，由社区用户标注，许可随原项目。
