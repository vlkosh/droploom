import { loadServerConfig } from './config.js';
import { buildServer } from './server.js';

const main = async (): Promise<void> => {
  const config = loadServerConfig();
  const app = buildServer(config);

  const shutdown = async (signal: NodeJS.Signals): Promise<void> => {
    app.log.info({ signal }, 'shutting down');
    await app.close();
    process.exit(0);
  };

  process.once('SIGINT', () => void shutdown('SIGINT'));
  process.once('SIGTERM', () => void shutdown('SIGTERM'));

  await app.listen({ host: config.host, port: config.port });
};

main().catch((error: unknown) => {
  console.error('Failed to start droploom:', error);
  process.exit(1);
});
