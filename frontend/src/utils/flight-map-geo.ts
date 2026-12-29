/**
 * 航线地图的地理坐标与投影。
 *
 * 为什么：原实现用 ECharts `layout: 'force'` 力导向图，在移动端每帧在 JS 主线程
 * 跑力模拟收敛，73+ 城市直接卡顿；且力布局没有"按内容适配"，节点按固定像素边长
 * 散到屏幕外，可视区显得小，缩放又没有上下限、显得"太灵敏"。
 *
 * 改成 `layout: 'none'` 后，用真实经纬度把城市投影到画布。ECharts 的 View 坐标系
 * 会自动把节点包围盒适配到画布 80%（见 echarts/lib/chart/graph/createView.js 的
 * getViewRect + getLayoutRect），于是：零模拟成本 = 流畅；初始就完整可见 = 可视区大；
 * 再配合 series 的 scaleLimit 收敛缩放范围。
 *
 * 数据来源：73 个通航城市（cities.ts 的 PRESET_CITIES）的市辖区中心坐标，只用于
 * 相对位置展示，不要求亚度级精度。机场实体目前不存经纬度，故放前端静态表，新增
 * 机场若不在表内走兜底散开，不影响可用。
 */

export interface GeoCoord {
  lon: number;
  lat: number;
}

/** 通航城市中心经纬度（市辖区/机场所在城市，非机场跑道精确坐标） */
export const CITY_COORDS: Record<string, GeoCoord> = {
  // 主干枢纽（cities.ts PRESET_MAJOR_CITIES 顺序）
  '重庆': { lon: 106.55, lat: 29.56 },
  '北京': { lon: 116.41, lat: 39.9 },
  '海口': { lon: 110.32, lat: 20.04 },
  '西安': { lon: 108.94, lat: 34.34 },
  '深圳': { lon: 114.06, lat: 22.55 },
  '乌鲁木齐': { lon: 87.62, lat: 43.83 },
  '郑州': { lon: 113.63, lat: 34.75 },
  '广州': { lon: 113.26, lat: 23.13 },
  '杭州': { lon: 120.16, lat: 30.29 },
  '三亚': { lon: 109.51, lat: 18.25 },
  '天津': { lon: 117.2, lat: 39.08 },
  '长沙': { lon: 112.94, lat: 28.23 },
  '南宁': { lon: 108.37, lat: 22.82 },
  '贵阳': { lon: 106.63, lat: 26.65 },
  '成都': { lon: 104.07, lat: 30.57 },
  // 其余通航城市（cities.ts PRESET_OTHER_CITIES 拼音序）
  '阿勒泰': { lon: 88.14, lat: 47.85 },
  '阿尔山': { lon: 119.94, lat: 47.18 },
  '安庆': { lon: 117.05, lat: 30.52 },
  '北海': { lon: 109.12, lat: 21.48 },
  '昌都': { lon: 97.17, lat: 31.14 },
  '长春': { lon: 125.32, lat: 43.9 },
  '大连': { lon: 121.61, lat: 38.91 },
  '大理': { lon: 100.23, lat: 25.6 },
  '二连浩特': { lon: 111.98, lat: 43.65 },
  '福州': { lon: 119.3, lat: 26.08 },
  '桂林': { lon: 110.29, lat: 25.27 },
  '哈尔滨': { lon: 126.63, lat: 45.8 },
  '哈密': { lon: 93.51, lat: 42.83 },
  '合肥': { lon: 117.23, lat: 31.82 },
  '和田': { lon: 79.92, lat: 37.11 },
  '菏泽': { lon: 115.48, lat: 35.23 },
  '呼和浩特': { lon: 111.75, lat: 40.84 },
  '呼伦贝尔': { lon: 119.77, lat: 49.21 },
  '惠州': { lon: 114.42, lat: 23.11 },
  '霍林郭勒': { lon: 119.66, lat: 45.53 },
  '济南': { lon: 117.12, lat: 36.65 },
  '鸡西': { lon: 130.97, lat: 45.3 },
  '揭阳': { lon: 116.37, lat: 23.55 },
  '九江': { lon: 116.0, lat: 29.71 },
  '昆明': { lon: 102.83, lat: 24.88 },
  '兰州': { lon: 103.83, lat: 36.06 },
  '丽江': { lon: 100.23, lat: 26.86 },
  '丽水': { lon: 119.92, lat: 28.45 },
  '连云港': { lon: 119.22, lat: 34.6 },
  '林芝米林': { lon: 94.36, lat: 29.21 },
  '临沂': { lon: 118.36, lat: 35.1 },
  '南昌': { lon: 115.86, lat: 28.68 },
  '南京': { lon: 118.8, lat: 32.06 },
  '攀枝花': { lon: 101.72, lat: 26.58 },
  '青岛': { lon: 120.38, lat: 36.07 },
  '泉州': { lon: 118.59, lat: 24.87 },
  '厦门': { lon: 118.09, lat: 24.48 },
  '上海': { lon: 121.47, lat: 31.23 },
  '上饶': { lon: 117.94, lat: 28.45 },
  '沈阳': { lon: 123.43, lat: 41.8 },
  '石家庄': { lon: 114.51, lat: 38.04 },
  '太原': { lon: 112.55, lat: 37.87 },
  '通辽': { lon: 122.24, lat: 43.65 },
  '温州': { lon: 120.7, lat: 28.0 },
  '乌海': { lon: 106.82, lat: 39.66 },
  '乌兰浩特': { lon: 122.09, lat: 46.07 },
  '武汉': { lon: 114.31, lat: 30.59 },
  '西宁': { lon: 101.78, lat: 36.62 },
  '西双版纳': { lon: 100.8, lat: 22.01 },
  '信阳': { lon: 114.09, lat: 32.15 },
  '徐州': { lon: 117.28, lat: 34.26 },
  '宜昌': { lon: 111.29, lat: 30.69 },
  '银川': { lon: 106.23, lat: 38.49 },
  '榆林': { lon: 109.73, lat: 38.29 },
  '于田': { lon: 81.68, lat: 36.86 },
  '玉树': { lon: 97.01, lat: 33.0 },
  '舟山': { lon: 122.21, lat: 30.0 },
  '珠海': { lon: 113.58, lat: 22.27 },
};

/** 城市名 → 稳定整数散列，用于未知城市的兜底散开位置 */
function hashString(s: string): number {
  let h = 0;
  for (let i = 0; i < s.length; i++) {
    h = (h * 31 + s.charCodeAt(i)) >>> 0;
  }
  return h;
}

export interface ProjectedPoint {
  x: number;
  y: number;
}

/**
 * 把一组城市（含出发地）投影到以出发地为原点的平面坐标。
 * x 向东为正（经度差乘 cos(纬度) 缩放，让东西向距离更接近真实比例），
 * y 向北为正，但 ECharts 画布 y 轴向下，故纬度差取负。
 * 返回单位是"度"，最终显示比例交给 ECharts 自动适配。
 */
export function projectCities(origin: string, cities: string[]): Record<string, ProjectedPoint> {
  const originCoord = CITY_COORDS[origin];
  const lon0 = originCoord?.lon ?? 105;
  const lat0 = originCoord?.lat ?? 35;
  const cosLat0 = Math.cos((lat0 * Math.PI) / 180);

  const result: Record<string, ProjectedPoint> = {};
  for (const city of cities) {
    const c = CITY_COORDS[city];
    if (c) {
      result[city] = {
        x: (c.lon - lon0) * cosLat0,
        y: -(c.lat - lat0),
      };
    } else {
      // 兜底：不在坐标表里的新机场，按名字哈希在出发地周围一圈散开，保证可见且不叠在原点
      const h = hashString(city);
      const angle = ((h % 360) * Math.PI) / 180;
      const r = 3 + (h % 5);
      result[city] = {
        x: Math.cos(angle) * r * cosLat0,
        y: -Math.sin(angle) * r,
      };
    }
  }
  return result;
}
