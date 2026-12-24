// 预序列化 JSON 的私有附件（Symbol.for 可跨模块共享，不进入 JSON.stringify）。
// 只作为发送层优化：值本身仍是原来的 JS 对象，调用方/测试拿到的字段不变。
export const PREPARED_JSON = Symbol.for("hongguo-web.prepared-json");

export function attachPreparedJson(value, descriptor) {
  if (!value || typeof value !== "object") return value;
  Object.defineProperty(value, PREPARED_JSON, { value: descriptor, enumerable: false, configurable: true });
  return value;
}

export function getPreparedJson(value) {
  return value && typeof value === "object" ? value[PREPARED_JSON] : undefined;
}
