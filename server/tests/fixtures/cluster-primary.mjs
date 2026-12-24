// 集群测试驱动：使用替身 worker 运行真实的 runCluster 代理/故障编排逻辑。
import { fileURLToPath } from "node:url";
import { runCluster } from "../../cluster.mjs";
const workerExec = fileURLToPath(new URL("./cluster-worker.mjs", import.meta.url));
await runCluster({
  root: process.env.HG_TEST_ROOT,
  dataDir: process.env.DATA_DIR,
  concurrency: Number(process.env.WEB_CONCURRENCY || 3),
  workerExec,
});
