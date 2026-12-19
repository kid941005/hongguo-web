// 日志节流：高频上游/访问日志只保留首条，窗口结束再补一条汇总。
//
// 为什么需要：播放一集会产生几十条 Range 请求，上游一挂就是整屏 502；
// 每条都打一行 JSON 既看不清真正的第一条错误，也会把容器日志配额迅速吃掉。
// 这里只做「同一 key 在窗口内最多一条」，不改变状态机，也不挂长驻定时器。
const DEFAULTS = {
  intervalMs: 30 * 1000,
  maxKeys: 500,
};

export function createLogThrottle(options = {}) {
  const config = { ...DEFAULTS, ...options };
  const logger = options.logger || ((line) => console.log(line));
  const slots = new Map();
  let total = 0;
  let suppressed = 0;

  function write(entry) {
    if (typeof entry === "string") logger(entry);
    else logger(JSON.stringify(entry));
  }

  function log(key, entry, now = Date.now()) {
    const slot = slots.get(key);
    total += 1;
    if (!slot) {
      slots.set(key, { at: now, suppressed: 0 });
      write(entry);
      return true;
    }
    if (now - slot.at >= config.intervalMs) {
      const count = slot.suppressed;
      slot.at = now;
      slot.suppressed = 0;
      // 汇总条保留原 entry 的字段，只多一个 suppressed，便于直接 grep 同一 event。
      write(typeof entry === "object" && entry ? { ...entry, suppressed: count } : entry);
      return true;
    }
    slot.suppressed += 1;
    suppressed += 1;
    if (slots.size > config.maxKeys) {
      // 只清最久没用的那一批；正常路径的 key 数量是「路径/状态」级别，不会真到 500。
      const stale = Array.from(slots.entries())
        .sort((a, b) => a[1].at - b[1].at)
        .slice(0, Math.max(1, Math.floor(config.maxKeys / 10)));
      for (const [item] of stale) slots.delete(item);
    }
    return false;
  }

  log.stats = () => ({ keys: slots.size, total, suppressed });
  log.clear = () => slots.clear();
  return log;
}
