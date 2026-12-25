// 内存预算检查点：用真实的缓存刷新流程（scheduledRefreshDestinationCache）+ 生产堆上限跑一遍，
// 断言峰值 RSS 低于 Render 免费实例的 512MB 预算。
//
// 背景：Render 免费后端只有 512MB。全量航班约 2 万条，单城的中转建图/路线收集堆峰值约
// 60–130MB；并发 3 时峰值 RSS 可达 ~850MB，会被 OOM 静默杀掉（表现为实例反复重启、503）。
// 任何改动缓存刷新并发度、全量加载方式或去掉 --max-old-space-size 的修改，都应在这里被拦住。
//
// 用法：先 `npm --prefix backend run build`，再 `npm --prefix backend run memory:check`。
const { spawnSync } = require('node:child_process');
const { copyFileSync, mkdtempSync, readFileSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join, resolve } = require('node:path');

const root = resolve(__dirname, '..');
const SNAPSHOT_DB = resolve(root, 'data/flight-crawler.db');
// 峰值出现得早；限制城市数让 CI 里也跑得快，同时足以覆盖并发/加载方式的回归。
const MAX_CITIES = Number(process.env.CACHE_SWEEP_MEMORY_CITIES || 30);
// Render 免费实例 512MB，留出操作系统与原生内存余量。
const BUDGET_MB = Number(process.env.CACHE_SWEEP_MEMORY_BUDGET_MB || 470);

function readStartProdFlag() {
  const pkg = JSON.parse(readFileSync(resolve(root, 'package.json'), 'utf8'));
  const startProd = pkg.scripts && pkg.scripts['start:prod'];
  if (!startProd) throw new Error('package.json 缺少 start:prod 脚本');
  const match = startProd.match(/--max-old-space-size=(\d+)/);
  if (!match) {
    throw new Error(`start:prod 必须带 --max-old-space-size 上限（当前：${startProd}）`);
  }
  return { flag: `--max-old-space-size=${match[1]}`, capMb: Number(match[1]) };
}

function maxRssMb() {
  const { maxRSS } = process.resourceUsage();
  // Node 文档写 KB，但部分平台/版本返回字节；按量级判断（进程 RSS 不会低于 10MB）。
  const kb = maxRSS > 10_000_000 ? maxRSS / 1024 : maxRSS;
  return Math.round(kb / 1024);
}

async function runWorker() {
  const { NestFactory } = require(resolve(root, 'node_modules/@nestjs/core'));
  const { AppModule } = require(resolve(root, 'dist/app.module'));
  const { FlightService } = require(resolve(root, 'dist/modules/flight/flight.service'));

  const app = await NestFactory.createApplicationContext(AppModule, { logger: ['error'] });
  try {
    const flightService = app.get(FlightService);
    // CrawlerModule 以字符串 token 提供真实实现（CRAWLER_ENABLED !== 'false'）
    const crawlerService = app.get('CrawlerService');
    const { cityList, minDate, maxDate } = await flightService.getAvailableCities();
    const cities = cityList.slice(0, MAX_CITIES);
    const started = Date.now();
    await crawlerService.scheduledRefreshDestinationCache({
      startDate: minDate,
      endDate: maxDate,
      cities,
    });
    const result = {
      cities: cities.length,
      totalCities: cityList.length,
      ms: Date.now() - started,
      maxRssMb: maxRssMb(),
      rssMb: Math.round(process.memoryUsage().rss / 1024 / 1024),
    };
    console.log(`CACHE_SWEEP_MEMORY_RESULT ${JSON.stringify(result)}`);
  } finally {
    await app.close();
  }
}

function runParent() {
  if (!require('node:fs').existsSync(SNAPSHOT_DB)) {
    console.error(`缺少航班快照：${SNAPSHOT_DB}`);
    process.exit(1);
  }
  let { flag, capMb } = readStartProdFlag();
  const workDir = mkdtempSync(join(tmpdir(), 'cache-sweep-memory-'));
  const dbPath = join(workDir, 'snapshot.db');
  copyFileSync(SNAPSHOT_DB, dbPath);

  const env = Object.fromEntries(
    ['PATH', 'HOME', 'TMPDIR', 'LANG', 'CI']
      .filter(key => process.env[key] !== undefined)
      .map(key => [key, process.env[key]]),
  );
  Object.assign(env, {
    DB_DATABASE: dbPath,
    FLIGHT_IGNORE_ENV_FILE: 'true',
    NODE_ENV: 'test',
    CRAWLER_AUTO_CRAWL: 'false',
    // 禁用启动预热，避免干扰本次测量
    BOOT_CACHE_WARMUP_DELAY_MS: '0',
    CACHE_SWEEP_MEMORY_CITIES: String(MAX_CITIES),
  });

  const child = spawnSync(
    process.execPath,
    [flag, __filename, '--worker'],
    // cwd 用临时目录，避免 CrawlerService 在仓库里创建 debug-screenshots
    { cwd: workDir, env, encoding: 'utf8', timeout: 170_000 },
  );
  rmSync(workDir, { recursive: true, force: true });

  if (child.error) throw child.error;
  if (child.signal) {
    console.error(`缓存刷新子进程被信号终止：${child.signal}（很可能超过堆上限 ${capMb}MB）`);
    process.exit(1);
  }
  if (child.status !== 0) {
    console.error(`缓存刷新子进程失败（退出码 ${child.status}）：`);
    console.error((child.stderr || child.stdout || '').slice(-2000));
    process.exit(1);
  }

  const line = (child.stdout || '').split('\n').find(l => l.startsWith('CACHE_SWEEP_MEMORY_RESULT '));
  if (!line) {
    console.error('未找到内存测量结果输出');
    process.exit(1);
  }
  const result = JSON.parse(line.slice('CACHE_SWEEP_MEMORY_RESULT '.length));
  const ok = result.maxRssMb <= BUDGET_MB;
  console.log(
    `cache-sweep memory: peakRSS=${result.maxRssMb}MB budget=${BUDGET_MB}MB heapCap=${capMb}MB ` +
    `cities=${result.cities}/${result.totalCities} time=${result.ms}ms`,
  );
  if (!ok) {
    console.error(`❌ 峰值 RSS ${result.maxRssMb}MB 超过预算 ${BUDGET_MB}MB（Render 免费实例 512MB 会被 OOM）`);
    process.exit(1);
  }
  console.log('✅ 缓存刷新内存在预算内');
}

if (process.argv.includes('--worker')) {
  runWorker().catch(error => {
    console.error(error);
    process.exit(1);
  });
} else {
  try {
    runParent();
  } catch (error) {
    console.error(error.message);
    process.exit(1);
  }
}
