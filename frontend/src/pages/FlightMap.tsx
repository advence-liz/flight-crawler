import { useState, useEffect, useMemo, useRef } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import ReactEChartsCore from 'echarts-for-react/lib/core';
import * as echarts from 'echarts/core';
import { GraphChart } from 'echarts/charts';
import { TooltipComponent, LegendComponent, ToolboxComponent, GeoComponent } from 'echarts/components';
import { CanvasRenderer } from 'echarts/renderers';
import { LabelLayout } from 'echarts/features';
import chinaMap from '@/assets/china-map.json';

// 本页只用力导向图（graph）和中国地图底板（geo），按需注册避免打包全量 echarts（原方案把 bar/line/pie 等全部图表类型都打进了 bundle）
// ToolboxComponent 的 install() 内部已自带注册 SaveAsImage 等 feature，无需单独从 echarts/features 引入
// 注意：echarts/core 里 `use(installLabelLayout)` 是模块级副作用，而 echarts 的 package.json
// sideEffects 白名单不含 lib/export/core.js，生产构建会被 Rollup tree-shake 掉，导致 labelLayout
// （hideOverlap 隐藏重叠标签）在生产环境完全不生效、开发环境却正常。这里显式引入 LabelLayout 并
// 注册，把副作用落到本页自己的代码里，构建才会保留。
echarts.use([GraphChart, TooltipComponent, LegendComponent, ToolboxComponent, GeoComponent, CanvasRenderer, LabelLayout]);
// 注册中国地图底图：GeoComponent 的 install() 注册了 registerMap 实现，必须在 use 之后调用。
echarts.registerMap('china', chinaMap as any);
import {
  Card,
  Form,
  DatePicker,
  Button,
  Select,
  Space,
  message,
  Tag,
  Row,
  Col,
  Statistic,
  Radio,
  Grid,
} from 'antd';
import { SearchOutlined, SwapOutlined, ArrowRightOutlined, NodeIndexOutlined, GlobalOutlined, ShareAltOutlined } from '@ant-design/icons';
import dayjs from 'dayjs';
import { queryDestinations, getAvailableCities, DestinationResult, discoverTransferDestinations, TransferRoundTripDest, TransferOneWayDest } from '@/api/flight';
import { getDefaultOrigin, setOriginCookie, getDefaultDateRange } from '@/utils/cookie';
import { PRESET_CITIES, mergeOriginOptions } from '@/utils/cities';
import { resolveCityCoords } from '@/utils/flight-map-geo';
import { buildHashShareUrl, compactShareParams, normalizeShareParams } from '@/utils/share';
import ShareLinkModal from '@/components/ShareLinkModal';

const { useBreakpoint } = Grid;

// 力导向图 5 类节点/边配色。用 dataviz skill 的 validate_palette.js 跑过 --mode dark
// --surface #0f172a：亮度/纯度/对比度三项全过；5 类互相 all-pairs 对比在参考色板的 8 色家族体系下
// 无法同时通过 CVD 与色觉正常人区分度硬阈值（skill 自身文档也承认超过 3 类的 all-pairs 场景做不到，
// 只能靠折叠类目或二次编码兜底）——这是目前能找到的两两区分度最优解（枚举全部 C(8,5) 组合验证过），
// 配合本图已有的"文字标签常驻 + 去程实线/中转虚线/返程细虚线"三层线型区分兜底，不靠颜色单独承载身份。
const GRAPH_COLORS = {
  origin: '#c98500', // 出发地：黄
  roundTrip: '#008300', // 可往返：绿
  oneWay: '#3987e5', // 仅单程：蓝
  transferRoundTrip: '#e66767', // 中转往返：红
  transferOneWay: '#199e70', // 中转单程：青（原来是纯灰 #94a3b8，色度 0.035 跌破可读阈值会读成"没颜色"，
  // 换成低调的青色而不是抹掉色相，降权感靠更低的透明度/字重传达）
};

interface SelectedMapCity {
  id: string;
  name: string;
  nodeType: 'direct' | 'transfer';
  hasReturn?: boolean;
  isRoundTrip?: boolean;
  flightCount?: number;
  returnFlightCount?: number;
  outboundCount?: number;
  returnCount?: number;
  via?: string;
}

// ─── 主页面 ──────────────────────────────────────────────────
function FlightMap() {
  const [form] = Form.useForm();
  const navigate = useNavigate();
  const [searchParams] = useSearchParams();
  const screens = useBreakpoint();
  const isMobile = !screens.md; // < 768px
  const [loading, setLoading] = useState(false);
  const [destinations, setDestinations] = useState<DestinationResult[]>([]);
  const [availableOrigins, setAvailableOrigins] = useState<string[]>([]);
  const [origin, setOrigin] = useState('');
  const [viewMode, setViewMode] = useState<'all' | 'return' | 'oneway' | 'transfer'>('all');
  const [transferRoundTrip, setTransferRoundTrip] = useState<TransferRoundTripDest[]>([]);
  const [transferOneWay, setTransferOneWay] = useState<TransferOneWayDest[]>([]);
  const [transferLoading, setTransferLoading] = useState(false);
  const [selectedCity, setSelectedCity] = useState<SelectedMapCity | null>(null);
  const [shareUrl, setShareUrl] = useState('');
  const [shareSummary, setShareSummary] = useState('');
  const chartRef = useRef<ReactEChartsCore>(null);
  // 用 ref 存最新的点击处理逻辑，配合 onEvents 的稳定引用，避免闭包过期又不触发重绑定
  const clickHandlerRef = useRef<(params: any) => void>(() => {});
  // 防止移动端 touch 触发多次 click，300ms 内只响应一次
  const lastClickTimeRef = useRef<number>(0);
  // 保持 onEvents 引用稳定，避免 echarts-for-react 在每次 render 时反复解绑事件
  const stableOnEvents = useMemo(() => ({
    click: (params: any) => {
      const now = Date.now();
      if (now - lastClickTimeRef.current < 300) return;
      lastClickTimeRef.current = now;
      clickHandlerRef.current(params);
    }
  }), []);

  const doSearch = async (originVal: string, startDate: string, endDate: string, flightType: string) => {
    setLoading(true);
    setSelectedCity(null);
    setTransferRoundTrip([]);
    setTransferOneWay([]);
    try {
      const result = await queryDestinations({
        origin: originVal,
        startDate,
        endDate,
        flightType: (flightType || '2666权益卡航班') as '666权益卡航班' | '2666权益卡航班',
      });
      setDestinations(result.destinations);
      setOrigin(originVal);
      setOriginCookie(originVal);
      if (result.totalCount === 0) message.warning('未找到航班数据');
    } catch {
      message.error('查询失败，请稍后重试');
      return;
    } finally {
      setLoading(false);
    }

    // 主查询完成后，异步触发中转目的地发现（不阻塞主流程）
    setTransferLoading(true);
    discoverTransferDestinations({
      origin: originVal,
      departureDate: startDate,
      endDate,
      maxTransfers: 1,
    }).then(transferResult => {
      setTransferRoundTrip(transferResult.roundTrip);
      setTransferOneWay(transferResult.oneWay);
    }).catch(() => {
      // 中转查询失败不阻断主流程
    }).finally(() => {
      setTransferLoading(false);
    });
  };

  useEffect(() => {
    // 优先读取 URL 参数（从行程规划页面返回、或打开分享链接时携带），兼容新旧短链格式
    const urlParams = normalizeShareParams(searchParams);
    const urlOrigin = urlParams.get('origin');
    const urlDepartureDate = urlParams.get('departureDate');
    const urlReturnDate = urlParams.get('returnDate');
    const urlDepartureDateEnd = urlParams.get('departureDateEnd') || urlReturnDate;
    const urlFlightType = urlParams.get('flightType');
    const urlViewMode = urlParams.get('viewMode');

    const defaultOrigin = urlOrigin || getDefaultOrigin();
    form.setFieldValue('origin', defaultOrigin);
    if (urlDepartureDate && urlDepartureDateEnd) {
      form.setFieldValue('dateRange', [dayjs(urlDepartureDate), dayjs(urlDepartureDateEnd)]);
    }
    if (urlFlightType === '666权益卡航班' || urlFlightType === '2666权益卡航班') {
      form.setFieldValue('flightType', urlFlightType);
    }
    if (urlViewMode === 'all' || urlViewMode === 'return' || urlViewMode === 'oneway' || urlViewMode === 'transfer') {
      setViewMode(urlViewMode);
    }

    // 预设出发地兜底：不等接口返回就能选、能查，避免 Render 冷启动期间下拉框空着
    setAvailableOrigins(PRESET_CITIES);
    // 如果没有 URL 参数提供日期，使用今天~今天+30天（与目的地查询保持一致，命中缓存）
    if (!urlDepartureDate && !urlDepartureDateEnd) {
      const [defStart, defEnd] = getDefaultDateRange();
      form.setFieldValue('dateRange', [dayjs(defStart), dayjs(defEnd)]);
    }

    // 用预设 + 表单现有值立即触发首屏查询，不阻塞在城市列表接口上
    const initialValues = form.getFieldsValue();
    const initialRange = initialValues.dateRange || [];
    if (initialRange[0] && initialRange[1]) {
      doSearch(
        defaultOrigin,
        initialRange[0].format('YYYY-MM-DD'),
        initialRange[1].format('YYYY-MM-DD'),
        initialValues.flightType || '2666权益卡航班',
      );
    }

    // 城市列表接口只负责补充预设里没有的新机场
    getAvailableCities()
      .then(c => {
        setAvailableOrigins(prev => mergeOriginOptions(prev, c.cityList?.length ? c.cityList : c.origins));
      })
      .catch(console.error);
  }, []);

  const handleSearch = async (values: any) => {
    const [startDate, endDate] = values.dateRange;
    await doSearch(values.origin, startDate.format('YYYY-MM-DD'), endDate.format('YYYY-MM-DD'), values.flightType);
  };

  // 选中城市只更新信息栏，不能重算 chartOption；否则 notMerge 会重置布局和缩放。
  const returnDests = useMemo(() => destinations.filter(d => d.hasReturn), [destinations]);
  const onewayDests = useMemo(() => destinations.filter(d => !d.hasReturn), [destinations]);

  const visibleDests = useMemo(() => {
    if (viewMode === 'return') return returnDests;
    if (viewMode === 'oneway') return onewayDests;
    if (viewMode === 'transfer') return [];
    return destinations;
  }, [destinations, viewMode, returnDests, onewayDests]);

  // 在 transfer 模式下只显示中转节点；其他模式叠加中转节点
  const showTransfer = viewMode === 'all' || viewMode === 'transfer';

  const chartOption = useMemo(() => {
    const hasDirectDests = visibleDests.length > 0;
    const hasTransferDests = showTransfer && (transferRoundTrip.length > 0 || transferOneWay.length > 0);
    if (!origin || (!hasDirectDests && !hasTransferDests)) return null;

    // 响应式缩放：移动端缩小 20%，PC 端保持原尺寸（只影响字号/边宽/触点大小，不影响布局）
    const scale = isMobile ? 0.8 : 1;

    // 地理坐标：把出发地 + 直飞 + 中转目的地解析成 [经度, 纬度]，由 ECharts geo 坐标系
    // 投影到中国地图底图上（见 flight-map-geo.ts）。
    const geoCityIds = [
      origin,
      ...visibleDests.map(d => d.destination),
      ...(showTransfer ? transferRoundTrip.map(i => i.city) : []),
      ...(showTransfer ? transferOneWay.map(i => i.city) : []),
    ];
    const coords = resolveCityCoords(origin, geoCityIds);

    // 节点：出发地落在其真实地理位置上（其余城市按各自经纬度落在对应位置）
    const originCoord = coords[origin] ?? [105, 35];
    const nodes: any[] = [
      {
        id: origin,
        name: origin,
        symbol: 'circle',
        symbolSize: isMobile ? 32 : 6,
        value: originCoord,
        itemStyle: { color: 'rgba(0,0,0,0)', borderWidth: 0 },
        label: { show: true, color: GRAPH_COLORS.origin, fontWeight: 700, fontSize: Math.round(14 * scale), position: 'bottom' as const, distance: 4 },
        category: 0,
      },
    ];

    const edges: any[] = [];
    const addedNodeIds = new Set<string>([origin]);

    // 直飞目的地
    visibleDests.forEach(dest => {
      const isReturn = dest.hasReturn;
      if (!addedNodeIds.has(dest.destination)) {
        nodes.push({
          id: dest.destination,
          name: dest.destination,
          symbol: 'circle',
          symbolSize: isMobile ? 24 : 6,
          value: coords[dest.destination],
          itemStyle: { color: 'rgba(0,0,0,0)', borderWidth: 0 },
          label: {
            show: true,
            color: isReturn ? GRAPH_COLORS.roundTrip : GRAPH_COLORS.oneWay,
            fontSize: Math.round(12 * scale),
            fontWeight: isReturn ? 600 : 400,
            position: 'bottom' as const,
            distance: 4,
          },
          category: isReturn ? 1 : 2,
          flightCount: dest.flightCount,
          returnFlightCount: dest.returnFlightCount,
          hasReturn: isReturn,
          availableDates: dest.availableDates,
          returnAvailableDates: dest.returnAvailableDates,
          nodeType: 'direct',
        });
        addedNodeIds.add(dest.destination);
      }

      edges.push({
        source: origin,
        target: dest.destination,
        lineStyle: {
          color: isReturn ? GRAPH_COLORS.roundTrip : GRAPH_COLORS.oneWay,
          width: (isReturn ? 2 : 1) * scale,
          opacity: isReturn ? 0.8 : 0.45,
          curveness: 0.15,
        },
        symbol: ['none', 'arrow'],
        symbolSize: [0, 7 * scale],
        value: dest.flightCount,
        hasReturn: isReturn,
      });

      if (isReturn) {
        edges.push({
          source: dest.destination,
          target: origin,
          lineStyle: { color: GRAPH_COLORS.roundTrip, width: 1.5 * scale, opacity: 0.55, curveness: 0.15, type: 'dashed' },
          symbol: ['none', 'arrow'],
          symbolSize: [0, 6 * scale],
          value: dest.returnFlightCount,
          hasReturn: true,
          isReturn: true,
        });
      }
    });

    // 中转目的地
    if (showTransfer) {
      const addTransferNode = (city: string, isRoundTrip: boolean, via: string, outboundCount: number, returnCount?: number) => {
        if (!addedNodeIds.has(city)) {
          nodes.push({
            id: city,
            name: city,
            symbol: 'circle',
            symbolSize: isMobile ? 24 : 6,
            value: coords[city],
            itemStyle: { color: 'rgba(0,0,0,0)', borderWidth: 0 },
            label: {
              show: true,
              color: isRoundTrip ? GRAPH_COLORS.transferRoundTrip : GRAPH_COLORS.transferOneWay,
              fontSize: Math.round(11 * scale),
              fontWeight: isRoundTrip ? 500 : 400,
              position: 'bottom' as const,
              distance: 4,
            },
            category: isRoundTrip ? 3 : 4,
            nodeType: 'transfer',
            isRoundTrip,
            via,
            outboundCount,
            returnCount,
          });
          addedNodeIds.add(city);
        }

        // 中转虚线边（经由城市 → 目的地，或 origin → 目的地虚线）
        edges.push({
          source: origin,
          target: city,
          lineStyle: {
            color: isRoundTrip ? GRAPH_COLORS.transferRoundTrip : GRAPH_COLORS.transferOneWay,
            width: 1 * scale,
            opacity: 0.35,
            curveness: 0.25,
            type: 'dashed',
          },
          symbol: ['none', 'arrow'],
          symbolSize: [0, 5 * scale],
          isTransfer: true,
          isRoundTrip,
          via,
          outboundCount,
          returnCount,
        });
      };

      transferRoundTrip.forEach(item => {
        const outSeg = item.outboundRoutes[0].segments;
        const via = outSeg.length > 1 ? outSeg.slice(0, -1).map((s: any) => s.destination).join('、') : '';
        addTransferNode(item.city, true, via, item.outboundCount, item.returnCount);
      });

      transferOneWay.forEach(item => {
        const outSeg = item.routes[0].segments;
        const via = outSeg.length > 1 ? outSeg.slice(0, -1).map((s: any) => s.destination).join('、') : '';
        addTransferNode(item.city, false, via, item.routeCount);
      });
    }

    return {
      backgroundColor: '#0f172a',
      tooltip: {
        show: !isMobile,
        triggerOn: isMobile ? 'none' : 'mousemove|click',
        trigger: 'item',
        backgroundColor: 'rgba(15,23,42,0.95)',
        borderColor: '#334155',
        textStyle: { color: '#e2e8f0', fontSize: Math.round(13 * scale) },
        formatter: (params: any) => {
          if (params.dataType === 'node') {
            const d = params.data;
            const titleSize = Math.round(14 * scale);
            const subtitleSize = Math.round(12 * scale);
            const textSize = Math.round(13 * scale);

            if (d.id === origin) {
              return `<div style="font-weight:700;font-size:${titleSize}px;color:${GRAPH_COLORS.origin}">${d.name}</div><div style="color:#94a3b8;margin-top:${Math.round(2 * scale)}px;font-size:${subtitleSize}px">出发地</div>`;
            }
            if (d.nodeType === 'transfer') {
              const transferColor = d.isRoundTrip ? GRAPH_COLORS.transferRoundTrip : GRAPH_COLORS.transferOneWay;
              const lines = [
                `<div style="font-weight:700;font-size:${titleSize}px;margin-bottom:${Math.round(4 * scale)}px">${d.name}</div>`,
                d.via ? `<div style="color:${transferColor};font-size:${subtitleSize}px">经 ${d.via} 中转</div>` : '',
                `<div style="font-size:${textSize}px">去程：<b style="color:${transferColor}">${d.outboundCount} 条方案</b></div>`,
              ];
              if (d.isRoundTrip) {
                lines.push(`<div style="font-size:${textSize}px">返程：<b style="color:${transferColor}">${d.returnCount} 条方案</b></div>`);
                lines.push(`<div style="margin-top:${Math.round(4 * scale)}px;color:${transferColor};font-size:${subtitleSize}px">⇄ 中转往返</div>`);
              } else {
                lines.push(`<div style="margin-top:${Math.round(4 * scale)}px;color:${transferColor};font-size:${subtitleSize}px">→ 中转单程</div>`);
              }
              return lines.join('');
            }
            const lines = [
              `<div style="font-weight:700;font-size:${titleSize}px;margin-bottom:${Math.round(4 * scale)}px">${d.name}</div>`,
              `<div style="font-size:${textSize}px">✈ 去程：<b style="color:${GRAPH_COLORS.oneWay}">${d.flightCount} 班</b>（${d.availableDates?.length} 天）</div>`,
            ];
            if (d.hasReturn) {
              lines.push(`<div style="font-size:${textSize}px">↩ 返程：<b style="color:${GRAPH_COLORS.roundTrip}">${d.returnFlightCount} 班</b>（${d.returnAvailableDates?.length} 天）</div>`);
              lines.push(`<div style="margin-top:${Math.round(4 * scale)}px;color:${GRAPH_COLORS.roundTrip};font-size:${subtitleSize}px">⇄ 可往返</div>`);
            } else {
              lines.push(`<div style="margin-top:${Math.round(4 * scale)}px;color:${GRAPH_COLORS.oneWay};font-size:${subtitleSize}px">→ 仅单程</div>`);
            }
            return lines.join('');
          }
          if (params.dataType === 'edge') {
            const d = params.data;
            const titleSize = Math.round(13 * scale);
            const textSize = Math.round(12 * scale);
            if (d.isTransfer) {
              return `<div style="color:${d.isRoundTrip ? GRAPH_COLORS.transferRoundTrip : GRAPH_COLORS.transferOneWay};font-size:${titleSize}px">⇌ 中转${d.isRoundTrip ? '往返' : '单程'}</div><div style="font-size:${textSize}px">${d.source} → ${d.target}${d.via ? `（经 ${d.via}）` : ''}</div>`;
            }
            if (d.isReturn) {
              return `<div style="color:${GRAPH_COLORS.roundTrip};font-size:${titleSize}px">↩ 返程航线</div><div style="font-size:${textSize}px">${d.source} → ${d.target}：${d.value} 班</div>`;
            }
            return `<div style="color:${d.hasReturn ? GRAPH_COLORS.roundTrip : GRAPH_COLORS.oneWay};font-size:${titleSize}px">✈ 去程航线</div><div style="font-size:${textSize}px">${d.source} → ${d.target}：${d.value} 班</div>`;
          }
          return '';
        },
      },
      toolbox: {
        feature: {
          saveAsImage: {
            title: '保存为图片',
            backgroundColor: '#0f172a',
            pixelRatio: 2,
          },
        },
        // 默认 itemSize 15px 在移动端点击热区偏小，放大到 24px 并加大图标间距方便触控
        itemSize: isMobile ? 24 : 15,
        itemGap: isMobile ? 16 : 10,
        iconStyle: { borderColor: '#94a3b8' },
        top: 12,
        left: 12,
      },
      legend: isMobile ? { show: false } : {
        data: [
          { name: '出发地', icon: 'none', textStyle: { color: GRAPH_COLORS.origin, fontWeight: 700 } },
          { name: '可往返', icon: 'none', textStyle: { color: GRAPH_COLORS.roundTrip, fontWeight: 600 } },
          { name: '仅单程', icon: 'none', textStyle: { color: GRAPH_COLORS.oneWay } },
          { name: '中转往返', icon: 'none', textStyle: { color: GRAPH_COLORS.transferRoundTrip, fontWeight: 500 } },
          { name: '中转单程', icon: 'none', textStyle: { color: GRAPH_COLORS.transferOneWay } },
        ],
        textStyle: { color: '#94a3b8' },
        top: 12,
        right: 16,
      },
      geo: {
        map: 'china',
        roam: true,
        // 缩放范围收敛，避免捏合时"飞到天边"或怼进单个节点（治"缩放太灵敏"）
        scaleLimit: { min: 0.5, max: 8 },
        // 地图只作背景：静默后省份区域不拦截点击/悬浮，城市节点的点选和 hover 不被抢走；
        // roam 的拖拽/捏合由 MapDraw 的控制器处理，不受 silent 影响。
        silent: true,
        // 简约底图：比画布略亮的填充 + 细省界，不显示省名，hover/选中都不变色。
        itemStyle: { areaColor: '#16233a', borderColor: '#2a3b55', borderWidth: 0.6 },
        label: { show: false },
        emphasis: { disabled: true },
      },
      series: [
        {
          type: 'graph',
          // 节点坐标是 value: [经度, 纬度]，由 geo 坐标系投影到中国地图底图上；
          // 平移/缩放同样由 geo.roam 负责（graph 自带的 view 坐标系 roam 在 geo 坐标系下不启用）。
          coordinateSystem: 'geo',
          geoIndex: 0,
          draggable: !isMobile,
          selectedMode: isMobile ? 'single' : false,
          select: { label: { fontWeight: 700 } },
          nodes,
          edges,
          categories: [
            { name: '出发地' },
            { name: '可往返' },
            { name: '仅单程' },
            { name: '中转往返' },
            { name: '中转单程' },
          ],
          emphasis: {
            disabled: isMobile,
            focus: isMobile ? 'none' : 'adjacency',
            lineStyle: { width: isMobile ? 3 : 4 },
          },
          label: {
            position: 'bottom',
            distance: 4,
            padding: isMobile ? [6, 8] : 0,
          },
          // 地理布局会把华东/华南等城市挤在一起，标签默认全显示会密密麻麻重叠。
          // hideOverlap 按优先级（节点包围盒面积，同则按数据顺序：出发地 > 可往返 > 仅单程 > 中转，
          // 同类按航班数）贪心保留不重叠的标签、其余隐藏；放大时 ECharts 会重算布局让更多标签出现，
          // 桌面端 hover 仍可临时显示被隐藏的标签。
          labelLayout: { hideOverlap: true },
          edgeSymbol: ['none', 'arrow'],
          lineStyle: { curveness: 0.15 },
        },
      ],
    };
  }, [origin, visibleDests, showTransfer, transferRoundTrip, transferOneWay, isMobile]);

  // 图表在异步数据加载期间初始化，此时容器宽度可能尚未稳定（移动端断点/布局未就绪），
  // 而 echarts-for-react 的首次 resize 会被其 isInitialResize 守卫跳过，导致 geo 坐标系
  // 用瞬时错误宽度算地图适配、地图和节点比例/位置偏出屏幕。数据就绪后手动 resize 一次，
  // 强制按真实容器尺寸重算 geo 布局。
  useEffect(() => {
    if (!chartOption) return;
    const id = requestAnimationFrame(() => {
      chartRef.current?.getEchartsInstance()?.resize();
    });
    return () => cancelAnimationFrame(id);
  }, [chartOption]);

  /**
   * 该目的地是否具备返程能力。
   * 只有直飞可返或存在中转往返时才传 returnDate，否则规划页会被迫按往返查，
   * 对"仅单程可达"的城市（如北京→伊犁伊宁）必然查不到任何方案。
   */
  const isRoundTripDest = (city: string): boolean => {
    const direct = destinations.find(d => d.destination === city);
    if (direct) return direct.hasReturn;
    return transferRoundTrip.some(item => item.city === city);
  };

  const buildPlanUrl = (destination: string): string => {
    const values = form.getFieldsValue();
    const [startDate, endDate] = values.dateRange || [];
    const start = startDate ? startDate.format('YYYY-MM-DD') : '';
    const end = endDate ? endDate.format('YYYY-MM-DD') : '';
    const roundTrip = isRoundTripDest(destination);
    const p = compactShareParams({
      tab: 'plan',
      origin,
      destination,
      departureDate: start,
      departureDateEnd: end,
      ...(roundTrip ? { returnDate: start, returnDateEnd: end } : {}),
    });
    return `/route-planner?${p.toString()}`;
  };

  // 每次 render 更新 ref，确保点击时读到最新的出发地和日期范围
  clickHandlerRef.current = (params: any) => {
    const destination = params.data?.id;
    if (params.dataType !== 'node' || !destination || destination === origin) return;
    if (isMobile) {
      setSelectedCity(current => current?.id === destination ? null : params.data);
    } else {
      navigate(buildPlanUrl(destination));
    }
  };

  const clearSelection = () => {
    if (selectedCity) {
      chartRef.current?.getEchartsInstance()?.dispatchAction({ type: 'unselect', seriesIndex: 0, name: selectedCity.id });
    }
    setSelectedCity(null);
  };

  const changeViewMode = (mode: typeof viewMode) => {
    setSelectedCity(null);
    setViewMode(mode);
  };

  const openShare = () => {
    const values = form.getFieldsValue();
    const originVal = typeof values.origin === 'string' ? values.origin.trim() : '';
    const [startDate, endDate] = values.dateRange || [];
    if (!originVal) {
      message.warning('请先选择出发地');
      return;
    }
    if (!startDate || !endDate) {
      message.warning('请先选择日期范围');
      return;
    }
    const departureDate = startDate.format('YYYY-MM-DD');
    const departureDateEnd = endDate.format('YYYY-MM-DD');
    const flightType = values.flightType || '2666权益卡航班';
    const viewLabels: Record<typeof viewMode, string> = {
      all: '全部', return: '往返', oneway: '单程', transfer: '中转',
    };
    setShareSummary(`分享当前航线图条件：从 ${originVal} 出发 · ${departureDate} ~ ${departureDateEnd} · 权益卡 ${flightType.replace('权益卡航班', '')} · ${viewLabels[viewMode]}`);
    setShareUrl(buildHashShareUrl('/flight-map', {
      origin: originVal,
      departureDate,
      departureDateEnd,
      flightType,
      viewMode,
    }));
  };

  // 移动端地图按卡片宽度适配后，竖直方向多余空间会变成上下大片留白。
  // 中国地图底图（含南海诸岛）宽高比约 0.93，旧高度 70vh 在竖屏手机上会让地图只占一半；
  // 改为跟随可视宽度，使容器接近地图比例，ECharts 默认 10% 边距正好留给工具栏和底部标签。
  const mapHeight = isMobile ? Math.min(Math.round(window.innerHeight * 0.7), Math.round(window.innerWidth)) : 660;

  return (
    <Space direction="vertical" size="large" style={{ width: '100%' }}>
      <header className="pageIntro" style={{ marginBottom: 0 }}>
        <p className="pageEyebrow"><GlobalOutlined aria-hidden="true" /> 随心飞 · 航线地图</p>
        <h1 className="pageTitle">从地图看，能从这里飞去哪</h1>
        <p className="pageSubtitle">选择出发地、日期范围和权益卡，查看直飞、往返与中转可达城市，点选节点可直接规划路线。</p>
      </header>
      <Card>
        <Form
          form={form}
          layout={isMobile ? 'vertical' : 'inline'}
          onFinish={handleSearch}
          initialValues={{
            flightType: '2666权益卡航班',
            dateRange: [dayjs(), dayjs().add(30, 'day')],
          }}
        >
          {isMobile ? (
            <Row gutter={[8, 8]}>
              <Col xs={24}>
                <Form.Item name="origin" label="出发地" rules={[{ required: true, message: '请选择出发地' }]}>
                  <Select placeholder="请选择出发地" showSearch style={{ width: '100%' }}
                    filterOption={(input, option) => (option?.value?.toString() || '').includes(input)}
                    options={availableOrigins.map(c => ({ value: c, label: c }))} />
                </Form.Item>
              </Col>
              <Col xs={24}>
                <Form.Item name="dateRange" label="日期范围" rules={[{ required: true }]}>
                  <DatePicker.RangePicker style={{ width: '100%' }}
                    getPopupContainer={(trigger) => trigger.parentElement || document.body} placement="bottomLeft" />
                </Form.Item>
              </Col>
              <Col xs={24}>
                <Form.Item name="flightType" label="权益卡类型">
                  <Select style={{ width: '100%' }}>
                    <Select.Option value="666权益卡航班">666</Select.Option>
                    <Select.Option value="2666权益卡航班">2666</Select.Option>
                  </Select>
                </Form.Item>
              </Col>
              <Col xs={24}>
                <Form.Item>
                  <div style={{ display: 'flex', gap: 8 }}>
                    <Button type="primary" htmlType="submit" icon={<SearchOutlined />} loading={loading} style={{ flex: 1 }}>查询</Button>
                    <Button icon={<ShareAltOutlined />} onClick={openShare} style={{ flex: 1 }}>分享</Button>
                  </div>
                </Form.Item>
              </Col>
            </Row>
          ) : (
            <>
              <Form.Item name="origin" label="出发地" rules={[{ required: true, message: '请选择出发地' }]}>
                <Select placeholder="请选择出发地" style={{ width: 180 }} showSearch
                  filterOption={(input, option) => (option?.value?.toString() || '').includes(input)}
                  options={availableOrigins.map(c => ({ value: c, label: c }))} />
              </Form.Item>
              <Form.Item name="dateRange" label="日期范围" rules={[{ required: true }]}>
                <DatePicker.RangePicker />
              </Form.Item>
              <Form.Item name="flightType" label="权益卡">
                <Select style={{ width: 80 }}>
                  <Select.Option value="666权益卡航班">666</Select.Option>
                  <Select.Option value="2666权益卡航班">2666</Select.Option>
                </Select>
              </Form.Item>
              <Form.Item>
                <Space>
                  <Button type="primary" htmlType="submit" icon={<SearchOutlined />} loading={loading}>查询</Button>
                  <Button icon={<ShareAltOutlined />} onClick={openShare}>分享</Button>
                </Space>
              </Form.Item>
            </>
          )}
        </Form>
      </Card>

      {destinations.length > 0 && (
        <Card
          styles={{ body: { padding: 0 } }}
          title={
            <div>
              <div style={{ marginBottom: isMobile ? 12 : 0 }}>
                <span>航线关系图</span>
              </div>
              <Row gutter={[16, 16]}>
                <Col xs={8} sm={8} md={8}>
                  <Statistic
                    value={returnDests.length}
                    suffix={isMobile ? '' : '个可往返'}
                    title={isMobile ? '可往返' : undefined}
                    valueStyle={{ color: 'var(--green-text)', fontSize: isMobile ? 16 : 18 }}
                    prefix={<SwapOutlined />}
                  />
                </Col>
                <Col xs={8} sm={8} md={8}>
                  <Statistic
                    value={onewayDests.length}
                    suffix={isMobile ? '' : '个仅单程'}
                    title={isMobile ? '仅单程' : undefined}
                    valueStyle={{ color: 'var(--accent-text)', fontSize: isMobile ? 16 : 18 }}
                    prefix={<ArrowRightOutlined />}
                  />
                </Col>
                <Col xs={8} sm={8} md={8}>
                  <Statistic
                    value={transferRoundTrip.length + transferOneWay.length}
                    suffix={transferLoading ? (isMobile ? '...' : '搜索中...') : (isMobile ? '' : '个中转')}
                    title={isMobile ? '中转' : undefined}
                    valueStyle={{ color: 'var(--red-text)', fontSize: isMobile ? 16 : 18 }}
                    prefix={<NodeIndexOutlined />}
                  />
                </Col>
              </Row>
            </div>
          }
          extra={
            isMobile ? (
              <Radio.Group
                value={viewMode}
                onChange={e => changeViewMode(e.target.value)}
                size="small"
                optionType="button"
                buttonStyle="solid"
              >
                <Radio.Button value="all">全</Radio.Button>
                <Radio.Button value="return">往返</Radio.Button>
                <Radio.Button value="oneway">单程</Radio.Button>
                <Radio.Button value="transfer">中转</Radio.Button>
              </Radio.Group>
            ) : (
              <Space>
                <Space size={6}>
                  <Tag color="warning">出发地</Tag>
                  <Tag color="success">可往返</Tag>
                  <Tag color="processing">仅单程</Tag>
                  <Tag color="orange">中转</Tag>
                </Space>
                <Radio.Group
                  value={viewMode}
                  onChange={e => changeViewMode(e.target.value)}
                  size="small"
                  optionType="button"
                  buttonStyle="solid"
                >
                  <Radio.Button value="all">全部</Radio.Button>
                  <Radio.Button value="return">仅往返</Radio.Button>
                  <Radio.Button value="oneway">仅单程</Radio.Button>
                  <Radio.Button value="transfer">仅中转</Radio.Button>
                </Radio.Group>
              </Space>
            )
          }
        >
          {chartOption ? (
            <ReactEChartsCore
              ref={chartRef}
              echarts={echarts}
              option={chartOption}
              style={{ height: mapHeight, background: '#0f172a', touchAction: isMobile ? 'none' : undefined }}
              opts={{ renderer: 'canvas', devicePixelRatio: Math.min(window.devicePixelRatio || 1, 2) }}
              showLoading={loading}
              onEvents={stableOnEvents}
              // 图数据本就每次全量重算（chartOption 依赖 origin/destinations 全量重建），
              // 不依赖 merge 语义；notMerge 整体替换还能让新查询回到默认地理视野，
              // 代价是切城市后缩放/拖拽位置重置（符合直觉）。
              notMerge={true}
            />
          ) : (
            <div style={{ height: mapHeight, display: 'flex', alignItems: 'center', justifyContent: 'center', background: '#0f172a', color: '#94a3b8' }}>
              暂无数据
            </div>
          )}
          <div style={{ padding: '8px 16px', background: '#0f172a', color: '#94a3b8', fontSize: isMobile ? 11 : 12, borderTop: '1px solid #1e293b' }}>
            {isMobile ? (
              <span>提示：单指平移 · 双指缩放 · 轻点选中，再点取消</span>
            ) : (
              <span>提示：可拖拽节点调整布局 · 滚轮缩放 · 悬浮节点查看详情 · <span style={{ color: GRAPH_COLORS.oneWay }}>点击目的地节点跳转行程规划</span></span>
            )}
          </div>
          {isMobile && (selectedCity ? (
            // 选中城市后把「规划路线」固定在屏幕底部：移动端地图高度接近屏幕宽度，若继续放在地图下方，
            // 按钮会被顶出可视区域，用户看不到也点不到。fixed 定位不占文档流，选中前后地图高度不变。
            <div data-testid="flight-map-selection" role="region" aria-label="已选目的地"
              style={{
                position: 'fixed', left: 0, right: 0, bottom: 0, zIndex: 1001,
                padding: '12px 16px', paddingBottom: 'calc(12px + env(safe-area-inset-bottom, 0px))',
                background: 'var(--bg-elevated)', borderTop: '1px solid var(--separator)',
                boxShadow: 'var(--shadow-float)', boxSizing: 'border-box',
              }}>
              <Space direction="vertical" size={8} style={{ width: '100%' }}>
                <div aria-live="polite" style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
                  <strong>{origin} → {selectedCity.name}</strong>
                  <Button type="text" aria-label="取消选择" onClick={clearSelection}>取消</Button>
                </div>
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
                  <div style={{ fontSize: '0.75rem', minWidth: 0 }}>
                    {selectedCity.nodeType === 'transfer' ? (
                      <>
                        <div>{selectedCity.isRoundTrip ? '中转往返' : '中转单程'}{selectedCity.via && ` · 经 ${selectedCity.via}`}</div>
                        <div>去程 {selectedCity.outboundCount} 条方案{selectedCity.isRoundTrip && ` · 返程 ${selectedCity.returnCount} 条`}</div>
                      </>
                    ) : (
                      <>
                        <div>{selectedCity.hasReturn ? '可往返' : '仅单程'}</div>
                        <div>去程 {selectedCity.flightCount} 班{selectedCity.hasReturn && ` · 返程 ${selectedCity.returnFlightCount} 班`}</div>
                      </>
                    )}
                  </div>
                  <Button type="primary" size="large" aria-label="规划路线" style={{ flexShrink: 0 }}
                    onClick={() => navigate(buildPlanUrl(selectedCity.id))}>规划路线</Button>
                </div>
              </Space>
            </div>
          ) : (
            <div data-testid="flight-map-selection" role="region" aria-label="已选目的地"
              style={{ padding: '12px 16px', minHeight: 124, boxSizing: 'border-box' }}>
              <div style={{ fontSize: '0.8125rem' }}>轻点地图中的城市查看航班，再选择「规划路线」。地图可继续平移和缩放。</div>
            </div>
          ))}
        </Card>
      )}
      <ShareLinkModal
        open={Boolean(shareUrl)}
        title="分享航线图"
        summary={shareSummary}
        url={shareUrl}
        onClose={() => setShareUrl('')}
      />
    </Space>
  );
}

export default FlightMap;
