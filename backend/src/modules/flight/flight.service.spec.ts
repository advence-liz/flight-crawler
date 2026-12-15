import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DataSource, Repository } from 'typeorm';
import { FlightService } from './flight.service';
import { Flight } from './entities/flight.entity';
import { Airport } from './entities/airport.entity';
import { QueryCache } from '../route/entities/query-cache.entity';

const date = '2026-12-16';
const row = (overrides: Partial<Flight> = {}): Partial<Flight> => ({
  flightNo: 'HU1234',
  origin: '北京首都',
  destination: '深圳',
  departureTime: new Date(`${date}T09:00:00.000Z`),
  arrivalTime: new Date(`${date}T12:00:00.000Z`),
  cardType: '2666权益卡航班',
  crawledAt: new Date('2026-12-09T00:00:00.000Z'),
  ...overrides,
});

describe('atomic flight snapshot replacement (SQLite)', () => {
  let db: DataSource;
  let directory: string;
  let service: FlightService;
  let flights: Repository<Flight>;
  let airports: Repository<Airport>;
  let cache: Repository<QueryCache>;
  const replace = (origin: string, day: string, values: Partial<Flight>[]) =>
    service.replaceFlightsByOriginAndDate(origin, day, values);

  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), 'flight-snapshot-test-'));
    db = await new DataSource({
      type: 'sqlite', database: join(directory, 'fixture.db'), synchronize: true, enableWAL: true, busyTimeout: 5000,
      entities: [Flight, Airport, QueryCache],
    }).initialize();
    flights = db.getRepository(Flight);
    airports = db.getRepository(Airport);
    cache = db.getRepository(QueryCache);
    service = new FlightService(flights, airports, cache);
    await airports.save([
      { name: '北京首都', city: '北京' },
      { name: '深圳', city: '深圳' },
    ]);
    await flights.save(row({ flightNo: 'HU0001' }));
    await cache.save({
      cacheKey: 'destinations|北京首都', data: '{"stale":true}',
      expireAt: new Date('2027-01-01T00:00:00.000Z'), createdAt: new Date(),
    });
  });

  afterEach(async () => {
    jest.restoreAllMocks();
    await db.destroy();
    await rm(directory, { recursive: true, force: true });
  });

  it('replaces only the target airport/day and derives exact card flags', async () => {
    await flights.save([
      row({ flightNo: 'HU0002', origin: '北京大兴' }),
      row({ flightNo: 'HU0003', departureTime: new Date('2026-12-17T00:00:00.000Z') }),
    ]);
    await replace('北京首都', date, [row({ flightNo: '8L1234' })]);
    const saved = await flights.find({ order: { flightNo: 'ASC' } });
    expect(saved.map(flight => flight.flightNo)).toEqual(['8L1234', 'HU0002', 'HU0003']);
    expect(saved[0]).toMatchObject({ has666Card: false, has2666Card: true });
    expect(await cache.count()).toBe(0);
  });

  it('commits successful empty results and clears stale planning caches', async () => {
    await replace('北京首都', date, []);
    expect(await flights.count()).toBe(0);
    expect(await cache.count()).toBe(0);
  });

  it('rolls back old rows, discovered airports and cache when any insert fails', async () => {
    await db.query(`CREATE TRIGGER reject_snapshot BEFORE INSERT ON flights
      WHEN NEW.flightNo = 'HU9999' BEGIN SELECT RAISE(ABORT, 'fixture insert rejected'); END`);
    await expect(replace('北京首都', date, [
      row({ flightNo: 'HU1234', destination: '长沙黄花' }),
      row({ flightNo: 'HU9999' }),
    ])).rejects.toThrow('fixture insert rejected');
    expect((await flights.find()).map(flight => flight.flightNo)).toEqual(['HU0001']);
    expect(await airports.findOneBy({ name: '长沙黄花' })).toBeNull();
    expect(await cache.count()).toBe(1);
  });

  it('does not silently ignore malformed rows or duplicate snapshot entries', async () => {
    await expect(replace('北京首都', date, [row(), row()])).rejects.toThrow();
    expect((await flights.find())[0].flightNo).toBe('HU0001');
    await expect(replace('北京首都', date, [row({ destination: undefined })])).rejects.toThrow();
    expect((await flights.find())[0].flightNo).toBe('HU0001');
    expect(await cache.count()).toBe(1);
  });

  it.each([
    { flightNo: '' },
    { flightNo: 'UNKNOWN' },
    { destination: '' },
    { destination: '未知' },
    { destination: '待解析' },
    { destination: '北京首都' },
    { arrivalTime: new Date('invalid') },
    { arrivalTime: new Date(`${date}T08:00:00.000Z`) },
    { crawledAt: new Date('invalid') },
  ])('preserves main required-field validation and its error code (%#)', async invalid => {
    await expect(replace('北京首都', date, [row(invalid)]))
      .rejects.toMatchObject({ code: 'CRAWL_VALIDATION_FAILURE' });
    expect((await flights.find())[0].flightNo).toBe('HU0001');
    expect(await airports.count()).toBe(2);
    expect(await cache.count()).toBe(1);
  });

  it('returns the deleted and actually stored counts required by targeted refresh', async () => {
    await expect(replace('北京首都', date, [row(), row({ flightNo: 'HU1235' })]))
      .resolves.toEqual({ deleted: 1, saved: 2 });
    await expect(replace('北京首都', date, [])).resolves.toEqual({ deleted: 2, saved: 0 });
  });

  it('detects silently skipped inserts and rolls back the complete snapshot', async () => {
    await db.query(`CREATE TRIGGER skip_snapshot BEFORE INSERT ON flights
      WHEN NEW.flightNo = 'HU9999' BEGIN SELECT RAISE(IGNORE); END`);
    await expect(replace('北京首都', date, [row(), row({ flightNo: 'HU9999' })]))
      .rejects.toThrow('Replacement stored incomplete flight rows');
    expect((await flights.find())[0].flightNo).toBe('HU0001');
    expect(await cache.count()).toBe(1);
  });

  it.each([undefined, true])('uses the stored default card type in normalized duplicate keys: %s', async deduplicate => {
    const incoming = [row({ cardType: undefined }), row({ cardType: '全部' })];
    const replacement = service.replaceFlightsByOriginAndDate('北京首都', date, incoming, { deduplicate });
    if (deduplicate) {
      await expect(replacement).resolves.toEqual({ deleted: 1, saved: 1 });
      expect(await flights.find()).toMatchObject([{ cardType: '全部', has666Card: true, has2666Card: true }]);
    } else {
      await expect(replacement).rejects.toThrow('UNIQUE constraint failed');
      expect((await flights.find())[0].flightNo).toBe('HU0001');
    }
  });

  it('rolls back replacement when cache invalidation fails', async () => {
    await db.query(`CREATE TRIGGER reject_cache_delete BEFORE DELETE ON query_cache
      BEGIN SELECT RAISE(ABORT, 'fixture cache rejected'); END`);
    await expect(replace('北京首都', date, [row()])).rejects.toThrow('fixture cache rejected');
    expect((await flights.find())[0].flightNo).toBe('HU0001');
    expect(await cache.count()).toBe(1);
  });

  it('does not register raw airport codes returned as flight destinations', async () => {
    await replace('北京首都', date, [
      row({ flightNo: 'HU1234', destination: '长沙黄花' }),
      row({ flightNo: 'GX8967', destination: 'ZZH' }),
    ]);
    expect(await airports.findOneBy({ name: 'ZZH' })).toBeNull();
    expect(await airports.findOneBy({ name: '长沙黄花' })).not.toBeNull();
    expect((await flights.find()).map(flight => flight.destination).sort()).toEqual(['ZZH', '长沙黄花']);
  });

  it('does not register raw airport codes when saving discovered flights', async () => {
    await service.saveFlights([row({ flightNo: 'GX8967', destination: 'ZZH' })]);
    expect(await airports.findOneBy({ name: 'ZZH' })).toBeNull();
  });

  it('rolls back when airport discovery fails', async () => {
    await db.query(`CREATE TRIGGER reject_airport BEFORE INSERT ON airports
      WHEN NEW.name = '长沙黄花' BEGIN SELECT RAISE(ABORT, 'fixture airport rejected'); END`);
    await expect(replace('北京首都', date, [row({ destination: '长沙黄花' })]))
      .rejects.toThrow('fixture airport rejected');
    expect((await flights.find())[0].flightNo).toBe('HU0001');
    expect(await cache.count()).toBe(1);
  });

  it('normalizes a single-airport alias without splitting its snapshot', async () => {
    await airports.save({ name: '大连', city: '大连' });
    await flights.save(row({ flightNo: 'HU0004', origin: '大连' }));
    const incoming = row({ origin: '大连周水子' });
    await replace('大连周水子', date, [incoming]);
    expect(await flights.countBy({ origin: '大连周水子' })).toBe(0);
    expect((await flights.findBy({ origin: '大连' })).map(flight => flight.flightNo)).toEqual(['HU1234']);
    expect(incoming.origin).toBe('大连周水子');
    expect(await airports.findOneBy({ name: '大连周水子' })).toBeNull();
  });

  it.each([undefined, true])('deduplicates normalized legacy keys only when explicitly enabled: %s', async deduplicate => {
    await airports.save({ name: '大连', city: '大连' });
    const incoming = [row({ destination: '大连', aircraftType: 'first' }), row({ destination: '大连周水子', aircraftType: 'second' })];
    const replacement = service.replaceFlightsByOriginAndDate('北京首都', date, incoming, deduplicate === undefined ? undefined : { deduplicate });
    if (deduplicate) {
      await expect(replacement).resolves.toEqual({ deleted: 1, saved: 1 });
      expect(await flights.find()).toMatchObject([{ flightNo: 'HU1234', destination: '大连', aircraftType: 'first' }]);
      expect(await cache.count()).toBe(0);
    } else {
      await expect(replacement).rejects.toThrow('UNIQUE constraint failed');
      expect((await flights.find())[0].flightNo).toBe('HU0001');
      expect(await cache.count()).toBe(1);
    }
    expect(incoming[1].destination).toBe('大连周水子');
  });

  it.each([
    ['北京首都', '北京大兴', '北京'],
    ['上海虹桥', '上海浦东', '上海'],
  ])('keeps distinct airports %s and %s', async (first, second, city) => {
    if (first !== '北京首都') await airports.save({ name: first, city });
    await flights.save(row({ flightNo: 'HU0004', origin: second }));
    await replace(first, date, [row({ origin: first, destination: second })]);
    expect(await flights.countBy({ origin: second })).toBe(1);
    expect((await flights.findBy({ origin: first }))[0].destination).toBe(second);
    expect(await airports.findOneBy({ name: second })).not.toBeNull();
  });

  it.each([
    [row({ origin: '北京大兴' }), date],
    [row({ departureTime: new Date('2026-12-17T00:00:00.000Z') }), date],
    [row({ departureTime: new Date('invalid') }), date],
    [row(), '2026-02-30'],
    [row(), '2026-12-16T00:00:00Z'],
  ])('refuses an invalid replacement scope before deleting old data (%#)', async (incoming, day) => {
    await expect(replace('北京首都', day, [incoming])).rejects.toThrow();
    expect((await flights.find())[0].flightNo).toBe('HU0001');
    expect(await airports.count()).toBe(2);
    expect(await cache.count()).toBe(1);
  });

  it('holds the WAL write lock before reading airports so ordinary writes wait without invalidating the snapshot', async () => {
    let reached!: () => void;
    let release!: () => void;
    const atRead = new Promise<void>(resolve => { reached = resolve; });
    const unblock = new Promise<void>(resolve => { release = resolve; });
    const original = DataSource.prototype.createQueryRunner;
    const observed = new WeakSet();
    const spy = jest.spyOn(DataSource.prototype, 'createQueryRunner').mockImplementation(function (this: DataSource, ...args) {
      const runner = Reflect.apply(original, this, args);
      if (this === db || observed.has(runner)) return runner;
      observed.add(runner);
      const query = runner.query.bind(runner);
      runner.query = async (...queryArgs: any[]) => {
        const result: any = await Reflect.apply(query, runner, queryArgs);
        if (/^SELECT .* FROM "airports"/.test(queryArgs[0])) { reached(); await unblock; }
        return result;
      };
      return runner;
    });
    const replacement = replace('北京首都', date, [row()]).then(
      value => ({ value }), error => ({ error }),
    );
    let write: Promise<unknown> | undefined;
    try {
      await atRead;
      write = cache.insert({ cacheKey: 'concurrent', data: '{}', expireAt: new Date('2027-01-01T00:00Z'), createdAt: new Date() });
      const settledBeforeRelease = await Promise.race([
        write.then(() => true),
        new Promise<boolean>(resolve => setTimeout(() => resolve(false), 50)),
      ]);
      release();
      const outcome = await replacement;
      await write;
      expect(settledBeforeRelease).toBe(false);
      expect(outcome).toEqual({ value: { deleted: 1, saved: 1 } });
      expect((await flights.find())[0].flightNo).toBe('HU1234');
      expect(await cache.findOneBy({ cacheKey: 'concurrent' })).not.toBeNull();
    } finally { release(); await replacement; await write; spy.mockRestore(); }
  });

  it('isolates replacement rollback from ordinary reads and unrelated writes', async () => {
    const other = await flights.save(row({ flightNo: 'HU0002', origin: '北京大兴' }));
    await db.query(`CREATE TRIGGER reject_snapshot BEFORE INSERT ON flights
      WHEN NEW.flightNo = 'HU9999' BEGIN SELECT RAISE(ABORT, 'fixture insert rejected'); END`);
    let reached!: () => void;
    let release!: () => void;
    let updateIssued!: () => void;
    const atInsert = new Promise<void>(resolve => { reached = resolve; });
    const unblock = new Promise<void>(resolve => { release = resolve; });
    const atUpdate = new Promise<void>(resolve => { updateIssued = resolve; });
    const original = DataSource.prototype.createQueryRunner;
    const observed = new WeakSet();
    const spy = jest.spyOn(DataSource.prototype, 'createQueryRunner').mockImplementation(function (this: DataSource, ...args) {
      const runner = Reflect.apply(original, this, args);
      if (observed.has(runner)) return runner;
      observed.add(runner);
      const query = runner.query.bind(runner);
      const mainConnection = this === db;
      runner.query = async (...queryArgs: any[]) => {
        if (/^INSERT INTO "flights"/.test(queryArgs[0])) { reached(); await unblock; }
        if (mainConnection && /^UPDATE "flights"/.test(queryArgs[0])) updateIssued();
        return Reflect.apply(query, runner, queryArgs);
      };
      return runner;
    });
    const replacement = replace('北京首都', date, [row({ flightNo: 'HU9999' })]).then(
      () => undefined, error => error,
    );
    try {
      await atInsert;
      const visible = await flights.countBy({ origin: '北京首都' });
      const update = flights.update(other.id!, { flightNo: 'HU1235' });
      await atUpdate;
      release();
      expect((await update).affected).toBe(1);
      expect(await replacement).toMatchObject({ message: expect.stringContaining('fixture insert rejected') });
      expect({ visible, unrelated: (await flights.findOneByOrFail({ id: other.id })).flightNo })
        .toEqual({ visible: 1, unrelated: 'HU1235' });
    } finally { release(); await replacement; spy.mockRestore(); }
  });

  it('closes its dedicated writer after commit and rollback without re-running schema initialization', async () => {
    await db.query(`CREATE TRIGGER reject_snapshot BEFORE INSERT ON flights
      WHEN NEW.flightNo = 'HU9999' BEGIN SELECT RAISE(ABORT, 'fixture insert rejected'); END`);
    const opened: DataSource[] = [];
    const options: any[] = [];
    const original = DataSource.prototype.initialize;
    jest.spyOn(DataSource.prototype, 'initialize').mockImplementation(function (this: DataSource) {
      opened.push(this); options.push(this.options);
      return Reflect.apply(original, this, []);
    });
    await replace('北京首都', date, [row()]);
    await expect(replace('北京首都', date, [row({ flightNo: 'HU9999' })])).rejects.toThrow();
    expect(opened).toHaveLength(2);
    for (const writer of opened) { expect(writer).not.toBe(db); expect(writer.isInitialized).toBe(false); }
    for (const option of options) expect(option).toMatchObject({ synchronize: false, dropSchema: false, migrationsRun: false });
    expect(db.isInitialized).toBe(true);
  });

  it('rejects in-memory replacement instead of using an unsafe shared transaction', async () => {
    const memory = await new DataSource({
      type: 'sqlite', database: ':memory:', synchronize: true, entities: [Flight, Airport, QueryCache],
    }).initialize();
    try {
      const memoryFlights = memory.getRepository(Flight);
      await memoryFlights.save(row({ flightNo: 'HU0001' }));
      const memoryService = new FlightService(memoryFlights, memory.getRepository(Airport), memory.getRepository(QueryCache));
      await expect(memoryService.replaceFlightsByOriginAndDate('北京首都', date, [])).rejects.toThrow('file-backed SQLite');
      expect(await memoryFlights.count()).toBe(1);
    } finally { await memory.destroy(); }
  });

  it('serializes concurrent SQLite replacements and releases the queue after failure', async () => {
    await db.query(`CREATE TRIGGER reject_snapshot BEFORE INSERT ON flights
      WHEN NEW.flightNo = 'HU9999' BEGIN SELECT RAISE(ABORT, 'fixture insert rejected'); END`);
    const results = await Promise.allSettled([
      replace('北京首都', date, [row({ flightNo: 'HU9999' })]),
      replace('北京首都', date, [row({ flightNo: 'Y81234' })]),
      replace('北京首都', '2026-12-17', [row({
        flightNo: '8L1234', departureTime: new Date('2026-12-17T23:00:00.000Z'),
        arrivalTime: new Date('2026-12-18T01:00:00.000Z'),
        cardType: '666权益卡航班,2666权益卡航班',
      })]),
    ]);
    expect(results.map(result => result.status)).toEqual(['rejected', 'fulfilled', 'fulfilled']);
    expect((await flights.find({ order: { flightNo: 'ASC' } })).map(flight => flight.flightNo))
      .toEqual(['8L1234', 'Y81234']);
    expect(await flights.findOneByOrFail({ flightNo: '8L1234' }))
      .toMatchObject({ has666Card: true, has2666Card: true });
  });
});
