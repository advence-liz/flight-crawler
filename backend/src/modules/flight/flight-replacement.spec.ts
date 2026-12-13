import { DataSource } from 'typeorm';
import { FlightService } from './flight.service';
import { Flight } from './entities/flight.entity';
import { Airport } from './entities/airport.entity';
import { QueryCache } from '../route/entities/query-cache.entity';

describe('atomic origin/day replacement', () => {
  let db: DataSource;
  let service: FlightService;
  const date = '2027-01-04';
  const original = { flightNo: 'HU1001', origin: '宁波', destination: '深圳', departureTime: new Date(`${date}T21:40:00Z`), arrivalTime: new Date('2027-01-05T00:05:00Z'), cardType: '2666权益卡航班', crawledAt: new Date() };
  beforeEach(async () => {
    db = await new DataSource({ type: 'sqlite', database: ':memory:', entities: [Flight, Airport, QueryCache], synchronize: true }).initialize();
    service = new FlightService(db.getRepository(Flight), db.getRepository(Airport), db.getRepository(QueryCache));
    await service.saveFlights([{ ...original }]);
  });
  afterEach(async () => { jest.restoreAllMocks(); await db.destroy(); });
  it('rolls back deletion if the replacement insert fails', async () => {
    jest.spyOn(FlightService.prototype, 'saveFlights').mockRejectedValueOnce(new Error('insert failed'));
    await expect((service as any).replaceFlightsByOriginAndDate('宁波', date, [{ ...original, flightNo: 'HU2001' }])).rejects.toThrow('insert failed');
    expect((await db.getRepository(Flight).find()).map(x => x.flightNo)).toEqual(['HU1001']);
  });
  it('rejects cross-origin/cross-date rows without touching existing flights', async () => {
    await expect((service as any).replaceFlightsByOriginAndDate('宁波', date, [{ ...original, origin: '广州' }])).rejects.toThrow();
    await expect((service as any).replaceFlightsByOriginAndDate('宁波', date, [{ ...original, departureTime: new Date('2027-01-05T21:40:00Z') }])).rejects.toThrow();
    expect(await db.getRepository(Flight).count()).toBe(1);
  });
  it('replaces a confirmed empty result transactionally', async () => {
    expect(await (service as any).replaceFlightsByOriginAndDate('宁波', date, [])).toEqual({ deleted: 1, saved: 0 });
    expect(await db.getRepository(Flight).count()).toBe(0);
  });
  it('rejects partially insertable results instead of losing older flights', async () => {
    await expect((service as any).replaceFlightsByOriginAndDate('宁波', date, [
      { ...original, flightNo: 'HU2001' }, { ...original, flightNo: 'HU2002', arrivalTime: undefined },
    ])).rejects.toThrow();
    expect((await db.getRepository(Flight).find()).map(x => x.flightNo)).toEqual(['HU1001']);
  });
  it('serializes simultaneous origin/day replacements on SQLite', async () => {
    await Promise.all([1, 2].map(n => (service as any).replaceFlightsByOriginAndDate('宁波', date, [{ ...original, flightNo: `HU200${n}` }])));
    expect((await db.getRepository(Flight).find()).map(x => x.flightNo)).toEqual(['HU2002']);
  });
});
