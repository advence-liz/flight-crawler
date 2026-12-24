import { ServiceUnavailableException } from '@nestjs/common';
import { AppController } from './app.controller';

describe('AppController', () => {
  it('reports ok when the database answers SELECT 1', async () => {
    const dataSource = { query: jest.fn().mockResolvedValue([{ 1: 1 }]) };
    const controller = new AppController(dataSource as any);
    await expect(controller.health()).resolves.toEqual({ status: 'ok' });
    expect(dataSource.query).toHaveBeenCalledWith('SELECT 1');
  });

  it('reports 503 when the database is not ready', async () => {
    const dataSource = { query: jest.fn().mockRejectedValue(new Error('SQLITE_BUSY')) };
    const controller = new AppController(dataSource as any);
    await expect(controller.health()).rejects.toThrow(ServiceUnavailableException);
  });
});
