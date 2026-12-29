import { createLogger } from './logger.js';
import { PusherPool } from './pusherClient.js';
import { StopsCache } from './stopsCache.js';
import { AisTcpServer } from './tcpServer.js';
import { VehicleStore } from './vehicleStore.js';

const MAINTENANCE_INTERVAL_MS = 5_000;

function waitWithUnref(ms) {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref?.();
  });
}

export class RapidKlAisBridge {
  constructor(
    config,
    {
      logger = createLogger(config.logLevel),
      fetchImpl = globalThis.fetch,
      WebSocketImpl = globalThis.WebSocket,
      nowFn = () => Date.now(),
      heartbeatIntervalMs = null,
      baseReconnectDelayMs = 1000,
      maxReconnectDelayMs = 30_000,
      pongTimeoutMs = 15_000,
      maintenanceIntervalMs = MAINTENANCE_INTERVAL_MS,
    } = {}
  ) {
    this.config = config;
    this.logger = logger;
    this.nowFn = nowFn;
    this.maintenanceIntervalMs = maintenanceIntervalMs;
    this.maintenanceTimer = null;

    this.stopsCache = new StopsCache({
      urls: config.gtfsUrls ?? [config.gtfsStopsUrl],
      refreshMs: config.gtfsRefreshMs,
      enabled: config.gtfsEnabled,
      includeMrtFeeder: config.includeMrtFeeder ?? true,
      onRoutesUpdated: ({ routes }) => {
        if (this.config.routeMode === 'all' && Array.isArray(routes) && routes.length > 0) {
          this.pusherPool.setRoutes(routes);
        }
      },
      logger,
      fetchImpl,
    });

    this.vehicleStore = new VehicleStore({
      routeShipTypes: config.routeShipTypes,
      defaultShipType: config.defaultShipType,
      minIntervalMs: config.minIntervalMs,
      type5IntervalMs: config.type5IntervalMs,
      staleTtlMs: config.staleTtlMs,
      maxFutureMs: config.maxFutureMs,
      stopsCache: this.stopsCache,
      fallbackRouteLabels: config.fallbackRouteLabels ?? null,
      logger,
    });

    this.tcpServer = new AisTcpServer({
      host: config.aisHost,
      port: config.aisPort,
      getInitialSentences: () => this.vehicleStore.getReplaySentences(this.nowFn()),
      logger,
    });

    this.pusherPool = new PusherPool({
      url: config.pusherUrl,
      origin: config.pusherOrigin,
      routes: config.routes,
      maxChannelsPerSocket: config.maxChannelsPerSocket ?? 100,
      subscribeBatchSize: config.subscribeBatchSize ?? 20,
      subscribeBatchDelayMs: config.subscribeBatchDelayMs ?? 100,
      onAvlData: (payload, channelRoute) => this.handleAvlData(payload, channelRoute),
      logger,
      baseReconnectDelayMs,
      maxReconnectDelayMs,
      pongTimeoutMs,
      heartbeatIntervalMs,
      WebSocketImpl,
    });
  }

  get pusherClient() {
    return this.pusherPool;
  }

  handleAvlData(payload, channelRoute) {
    const result = this.vehicleStore.ingest(payload, {
      channelRoute,
      nowMs: this.nowFn(),
    });

    if (!result.accepted) {
      this.logger?.debug(`Dropped packet (${result.reason})`, { busNo: result.busNo });
      return;
    }

    if (result.isNew) {
      this.logger?.info(
        `Tracking bus ${result.busNo} on ${result.route || channelRoute} (MMSI ${result.mmsi})`
      );
    }

    if (result.sentences.length > 0) {
      this.tcpServer.broadcast(result.sentences);
    }
  }

  runMaintenance() {
    const sentences = this.vehicleStore.collectPeriodicType5(this.nowFn());
    if (sentences.length > 0) {
      this.tcpServer.broadcast(sentences);
    }
  }

  async start() {
    const address = await this.tcpServer.start();
    const initialRefresh = this.stopsCache.start();

    const waitMs = this.config.gtfsStartupWaitMs ?? 0;
    if (this.config.routeMode === 'all' && this.config.gtfsEnabled && waitMs > 0 && initialRefresh) {
      await Promise.race([initialRefresh, waitWithUnref(waitMs)]);
    }

    this.maintenanceTimer = setInterval(() => {
      this.runMaintenance();
    }, this.maintenanceIntervalMs);
    this.maintenanceTimer.unref?.();

    this.pusherPool.start();
    this.logger?.info(
      `RapidKL AIS bridge started (mode=${this.config.routeMode ?? 'explicit'}, channels=${this.pusherPool.routeCount}, shards=${this.pusherPool.shardCount}, minIntervalMs=${this.config.minIntervalMs})`
    );
    return address;
  }

  async stop() {
    this.pusherPool.stop();
    if (this.maintenanceTimer) {
      clearInterval(this.maintenanceTimer);
      this.maintenanceTimer = null;
    }
    this.stopsCache.stop();
    await this.tcpServer.stop();
    this.logger?.info('RapidKL AIS bridge stopped');
  }
}
