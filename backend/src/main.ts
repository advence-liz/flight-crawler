import { NestFactory } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { Logger, ValidationPipe } from '@nestjs/common';
import { WINSTON_MODULE_NEST_PROVIDER } from 'nest-winston';
import { AppModule } from './app.module';
import { crawlerCiSocket } from './modules/crawler/crawler-ci.guard';
import { SiteAuthService } from './modules/route/site-auth.service';

async function bootstrap() {
  const app = await NestFactory.create<NestExpressApplication>(AppModule);
  // Render terminates TLS in front of the app; trust its single forwarding hop for the
  // client address used by anonymous guest network quotas.
  app.set('trust proxy', 1);

  // 使用 Winston 作为全局日志记录器
  app.useLogger(app.get(WINSTON_MODULE_NEST_PROVIDER));

  // 启用全局验证管道
  app.useGlobalPipes(
    new ValidationPipe({
      whitelist: true,
      transform: true,
      forbidNonWhitelisted: true,
    }),
  );

  // 启用 CORS：只放行自家前端和本地开发地址。
  // 仓库是公开的，接口清单人人可见，再放任 `*` 等于给所有网站发通行证
  // （写接口有 AdminGuard 兜底，但没必要把整张银行卡摊开）。
  // CORS_ORIGIN 支持逗号分隔多个来源；写 `*` 不再放行全部，而是忽略并回落到白名单。
  const DEFAULT_ORIGINS = [
    'https://flight-crawler-frontend.onrender.com',
    'http://localhost:5173',
    'http://localhost:8899',
    'http://localhost:8901',
  ];
  const rawCorsOrigin = process.env.CORS_ORIGIN || '';
  const configuredOrigins = rawCorsOrigin
    .split(',')
    .map((s) => s.trim())
    .filter((s) => Boolean(s) && s !== '*');
  if (rawCorsOrigin.includes('*')) {
    Logger.warn(
      `CORS_ORIGIN 配置为 "${rawCorsOrigin}"，通配符已忽略，改用内置白名单 ` +
        `（如需新增来源，请配置具体域名，逗号分隔）`,
      'Bootstrap',
    );
  }
  const allowedOrigins = configuredOrigins.length ? configuredOrigins : DEFAULT_ORIGINS;

  app.enableCors({
    // 不带 Origin 的请求（curl / 服务端调用 / 同源导航）不受 CORS 约束，直接放行
    origin: (origin: string | undefined, cb: (err: Error | null, allow?: boolean) => void) => {
      if (!origin || allowedOrigins.includes(origin)) return cb(null, true);
      return cb(null, false);
    },
    // 用 Authorization 头传 token，不用 cookie，因此不需要 credentials
    credentials: false,
  });

  const siteAuth = app.get(SiteAuthService);
  siteAuth.initialize();
  app.use(siteAuth.middleware);

  // 设置全局路由前缀
  app.setGlobalPrefix('api');

  // 收到 SIGTERM/SIGINT（Render 部署重启会发 SIGTERM）时优雅关停：
  // 停止接收新连接，把在途请求 drain 完再退出，避免部署窗口内请求被直接掐断变成"查询失败"。
  app.enableShutdownHooks();

  const port = process.env.PORT || 3000;
  const ciSocket = crawlerCiSocket();
  if (process.env.CRAWLER_CI_SOCKET && !ciSocket) throw Error('Invalid crawler CI socket configuration');
  if (ciSocket) {
    await app.listen(ciSocket);
    Logger.log('Crawler CI listening on a private Unix socket', 'Bootstrap');
    return;
  }
  await app.listen(port, process.env.HOST || '0.0.0.0');

  console.log(`🚀 应用已启动: http://localhost:${port}`);
  console.log(`📚 API 文档: http://localhost:${port}/api`);
}

bootstrap();
