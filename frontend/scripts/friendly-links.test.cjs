/* eslint-disable @typescript-eslint/no-var-requires -- This Node regression script uses CommonJS, like the existing smoke scripts. */
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { createRequire } = require('node:module');
const { resolve } = require('node:path');
const { test } = require('node:test');
const { runInNewContext } = require('node:vm');

const frontend = createRequire(resolve(__dirname, '../package.json'));
const React = frontend('react');
const { renderToStaticMarkup } = frontend('react-dom/server');
const { transpileModule, ModuleKind, JsxEmit } = frontend('typescript');
let pathname = '/';
let desktop = true;
const element = tag => ({ children, ...props }) => React.createElement(tag, props, children);
const dependencies = {
  antd: {
    Layout: Object.assign(element('div'), {
      Header: element('header'), Content: element('main'), Footer: element('footer'),
    }),
    Menu: () => null, Drawer: () => null, Button: element('button'),
    Grid: { useBreakpoint: () => ({ md: desktop }) },
  },
  'react-router-dom': {
    Link: ({ to, children, ...props }) => React.createElement('a', { ...props, href: to }, children),
    Outlet: () => null, useNavigate: () => () => {}, useLocation: () => ({ pathname }),
  },
  '@ant-design/icons': new Proxy({}, { get: () => () => null }),
  '@/api/ai-trip': { getAiTripStatus: async () => ({ chatEnabled: false }) },
  '@/hooks/useSiteSession': {
    useSiteSession: () => ({ session: { status: 'guest' }, options: { github: true } }),
  },
  './Layout.module.css': {},
  './TripAgentHost': { __esModule: true, default: () => null },
  './PageviewTracker': { __esModule: true, default: () => null },
};
const source = readFileSync(resolve(__dirname, '../src/components/Layout.tsx'), 'utf8');
const { outputText } = transpileModule(source, {
  compilerOptions: { module: ModuleKind.CommonJS, jsx: JsxEmit.ReactJSX, esModuleInterop: true },
});
const compiled = { exports: {} };
runInNewContext(outputText, {
  module: compiled, exports: compiled.exports,
  require: name => Object.hasOwn(dependencies, name) ? dependencies[name] : frontend(name),
});
const Layout = compiled.exports.default;

for (const mobile of [false, true]) {
  test(`friend link is available across public routes on ${mobile ? 'mobile' : 'desktop'}`, () => {
    desktop = !mobile;
    for (const route of ['/', '/destination', '/route-planner', '/guide', '/trip-agent']) {
      pathname = route;
      const html = renderToStaticMarkup(React.createElement(Layout));
      const header = html.match(/<header\b[^>]*>([\s\S]*?)<\/header>/)?.[1];
      assert.ok(header, `${route}: the shared layout must preserve its header`);
      const prominentLinks = header.match(/<nav\b[^>]*aria-label="友情链接"[^>]*>([\s\S]*?)<\/nav>/)?.[1];
      assert.ok(prominentLinks, `${route}: friend links must be integrated into the existing header`);
      assert.doesNotMatch(html.slice(html.indexOf('</header>') + 9, html.indexOf('<main')), /<nav/);
      assert.match(prominentLinks, /href="https:\/\/moyu-calendar\.onrender\.com\/"/);
      assert.match(prominentLinks, /href="https:\/\/github\.com\/advence-liz\/flight-crawler"/);
      assert.match(prominentLinks, /摸鱼日历/);
      assert.match(prominentLinks, /GitHub · 给个 Star/);
      assert.equal((prominentLinks.match(/target="_blank"/g) || []).length, 2);
      assert.equal((prominentLinks.match(/rel="noopener noreferrer"/g) || []).length, 2);
      const footer = html.match(/<footer\b[^>]*>([\s\S]*?)<\/footer>/)?.[1];
      assert.ok(footer, `${route}: the shared layout must have a footer`);
      assert.match(footer, /友情链接/);
      assert.match(footer, /<a\b[^>]*href="https:\/\/moyu-calendar\.onrender\.com\/"[^>]*>摸鱼日历<\/a>/);
      const githubLink = footer.match(/<a\b[^>]*href="https:\/\/github\.com\/advence-liz\/flight-crawler"[^>]*>GitHub · 给个 Star<\/a>/)?.[0];
      assert.ok(githubLink, `${route}: the footer must link to the public GitHub repository`);
      assert.match(githubLink, /target="_blank"/);
      assert.match(githubLink, /rel="noopener noreferrer"/);
      assert.match(footer, /target="_blank"/);
      assert.match(footer, /rel="noopener noreferrer"/);
    }
  });
}
