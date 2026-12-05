import { buildApp } from './app';
import { config } from './config';
import { migrate } from './migrate';

const app = await buildApp();
if (process.env.MIGRATE_ON_START !== 'false') await migrate((m) => app.log.info(m));
await app.listen({ port: config.port, host: process.env.HOST ?? '127.0.0.1' });
