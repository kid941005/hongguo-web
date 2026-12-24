// OTA 协议的大小/数量上限。
// http.mjs 需要校验上传体，但 updater.mjs 属于镜像内不可热更的引导层；旧镜像的引导甚至不导出
// MAX_* 常量。运行层如果从 updater.mjs import 这些值，新补丁在旧镜像上启动时就会因缺少导出而失败（issue #40）。
// 因此共享上限放在可由 OTA 补丁携带的独立模块中，updater.mjs 只负责转出保持兼容。
export const MAX_MANIFEST_BYTES = 2 * 1024 * 1024;
export const MAX_ARCHIVE_BYTES = 64 * 1024 * 1024;
export const MAX_UNPACKED_BYTES = 128 * 1024 * 1024;
export const MAX_FILES = 1000;
