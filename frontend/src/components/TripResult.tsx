import { ArrowRightOutlined } from '@ant-design/icons';
import type { AiTripResults, TripSearchCriteria } from '@/api/ai-trip';
import { formatFlightTime } from '@/utils/datetime';
import styles from './TripAgent.module.css';

const tripHours = (m: number) => `${Math.floor(m / 60)} 小时${m % 60 ? ` ${m % 60} 分` : ''}`;
type Option = AiTripResults['destinations'][number];

export function FlightDetails({ option }: { option: Option }) {
  return <div className={styles.segments}>
    <p>{option.reason} · 往返耗时 {tripHours(option.travelMinutes)}</p>
    {([['去程', option.bestOutbound], ['返程', option.bestReturn]] as const).map(([label, route]) =>
      <div className={styles.routeLeg} key={label}><strong>{label}</strong>
        {route.segments.map(flight => <div className={styles.flight} key={`${flight.flightNo}-${flight.departureTime}`}>
          <div><b>{flight.origin}</b><ArrowRightOutlined /><b>{flight.destination}</b></div>
          <span>{formatFlightTime(flight.departureTime)} → {formatFlightTime(flight.arrivalTime)}</span>
          <small>{flight.flightNo}{flight.cardType && ` · ${flight.cardType.split(',').join(' / ')}`}</small>
        </div>)}
      </div>)}
  </div>;
}

export function FlightOptions({ results }: { results: AiTripResults }) {
  return <div className={styles.options}>{results.destinations.map(item => <details key={item.city} className={styles.option}>
    <summary><strong>{item.city}</strong><span>{item.departDate.slice(5)} 去 / {item.returnDate.slice(5)} 回</span>
      <small>请假 {item.leaveDays} 天 · 停留 {tripHours(item.stayMinutes)}</small></summary>
    <FlightDetails option={item} />
  </details>)}</div>;
}

export function SearchCriteria({ value }: { value: TripSearchCriteria }) {
  const day = (i: number) => `周${'日一二三四五六'[i]}`;
  const items = [
    value.origin && `${value.origin}出发`, value.destination ? `前往${value.destination}` : '目的地不限',
    value.startDate && value.endDate && `${value.startDate} 至 ${value.endDate}`,
    value.card ? `${value.card} 卡` : '权益卡不限', value.maxTransfers ? '单程最多中转一次' : '仅直飞',
    value.departureWeekday != null && `去程${day(value.departureWeekday)}`, value.arrivalWeekday != null && `回程${day(value.arrivalWeekday)}落地`,
    value.departAfter && `去程 ${value.departAfter} 后起飞`, value.returnDepartAfter && `返程 ${value.returnDepartAfter} 后起飞`,
    value.arriveBefore && `返程 ${value.arriveBefore} 前落地`, value.maxLeaveDays != null && `最多请假 ${value.maxLeaveDays} 天`,
    value.minStayHours != null && `至少停留 ${value.minStayHours} 小时`, value.maxStayHours != null && `最多停留 ${value.maxStayHours} 小时`,
    !!value.excludeDestinations?.length && `排除 ${value.excludeDestinations.join('、')}`,
  ];
  return <details className={styles.criteria}><summary>本次查询条件</summary><p>{items.filter(Boolean).join(' · ')}</p></details>;
}
