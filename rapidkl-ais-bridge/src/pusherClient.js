const DEFAULT_ACTIVITY_TIMEOUT_S = 30;
const CHANNEL_PREFIX = 'avl.route.';

function parseJsonMaybe(value) {
  if (typeof value !== 'string') return value;
  try {
    return JSON.parse(value);
  } catch {
    return null;
  }
}

function normalizeRoutes(routes) {
  const seen = new Set();
  const list = [];
  for (const raw of routes ?? []) {
    const route = String(raw ?? '').trim().toUpperCase();
    if (route && !seen.has(route)) {
      seen.add(route);
      list.push(route);
    }
  }
  return list;
}

export class PusherClient {
  constructor({
    url,
    origin,
    routes = [],
    onAvlData,
    logger = null,
    baseReconnectDelayMs = 1000,
    maxReconnectDelayMs = 30_000,
    pongTimeoutMs = 15_000,
    heartbeatIntervalMs = null,
    subscribeBatchSize = 20,
    subscribeBatchDelayMs = 100,
    shardLabel = '',
    WebSocketImpl = globalThis.WebSocket,
  }) {
    this.url = url;
    this.origin = origin;
    this.routes = normalizeRoutes(routes);
    this.onAvlData = onAvlData;
    this.logger = logger;
    this.baseReconnectDelayMs = baseReconnectDelayMs;
    this.maxReconnectDelayMs = maxReconnectDelayMs;
    this.pongTimeoutMs = pongTimeoutMs;
    this.heartbeatIntervalMsOverride = heartbeatIntervalMs;
    this.subscribeBatchSize = Math.max(1, Number(subscribeBatchSize) || 20);
    this.subscribeBatchDelayMs = Math.max(0, Number(subscribeBatchDelayMs) || 0);
    this.shardPrefix = shardLabel ? `[${shardLabel}] ` : '';
    this.WebSocketImpl = WebSocketImpl;

    this.ws = null;
    this.stopped = false;
    this.established = false;
    this.reconnectAttempt = 0;
    this.reconnectTimer = null;
    this.heartbeatTimer = null;
    this.pongTimer = null;
    this.subscribeTimer = null;
    this.pendingSubscribes = [];
    this.subscribedRoutes = new Set();
    this.closedSockets = new WeakSet();
  }

  start() {
    if (this.ws || this.reconnectTimer) return;
    this.stopped = false;
    this.connect();
  }

  stop() {
    this.stopped = true;
    this.established = false;
    this.pendingSubscribes = [];
    this.subscribedRoutes.clear();
    this.clearTimers();
    this.clearSubscribeTimer();
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    const socket = this.ws;
    this.ws = null;
    if (socket) {
      this.closedSockets.add(socket);
      try {
        socket.close(1000, 'shutdown');
      } catch {
        // Ignore close errors during shutdown.
      }
    }
  }

  clearTimers() {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
    this.clearPongWatchdog();
  }

  clearPongWatchdog() {
    if (this.pongTimer) {
      clearTimeout(this.pongTimer);
      this.pongTimer = null;
    }
  }

  clearSubscribeTimer() {
    if (this.subscribeTimer) {
      clearTimeout(this.subscribeTimer);
      this.subscribeTimer = null;
    }
  }

  sendJson(payload) {
    const socket = this.ws;
    if (!socket || socket.readyState !== 1) return false;
    try {
      socket.send(JSON.stringify(payload));
      return true;
    } catch (err) {
      this.logger?.warn(`${this.shardPrefix}Failed to send Pusher frame: ${err.message}`);
      return false;
    }
  }

  startHeartbeat(activityTimeoutSeconds) {
    this.clearTimers();
    const timeoutS =
      Number.isFinite(activityTimeoutSeconds) && activityTimeoutSeconds > 0
        ? activityTimeoutSeconds
        : DEFAULT_ACTIVITY_TIMEOUT_S;
    const intervalMs =
      this.heartbeatIntervalMsOverride !== null
        ? this.heartbeatIntervalMsOverride
        : Math.max(5, timeoutS - 5) * 1000;

    this.heartbeatTimer = setInterval(() => {
      if (this.stopped || !this.ws || this.ws.readyState !== 1) return;
      this.logger?.debug(`${this.shardPrefix}Sending pusher:ping`);
      const sent = this.sendJson({ event: 'pusher:ping', data: {} });
      if (!sent) return;

      this.clearPongWatchdog();
      this.pongTimer = setTimeout(() => {
        if (this.stopped || !this.ws) return;
        this.logger?.warn(
          `${this.shardPrefix}Pusher pong timeout after ${this.pongTimeoutMs}ms; reconnecting`
        );
        const staleSocket = this.ws;
        try {
          staleSocket.close(4000, 'pong_timeout');
        } catch {
          this.handleSocketEnd(staleSocket, 'pong_timeout');
        }
      }, this.pongTimeoutMs);
      this.pongTimer.unref?.();
    }, intervalMs);
    this.heartbeatTimer.unref?.();
  }

  enqueueSubscribes(routes) {
    const pendingSet = new Set(this.pendingSubscribes);
    for (const route of routes) {
      if (!this.subscribedRoutes.has(route) && !pendingSet.has(route)) {
        this.pendingSubscribes.push(route);
        pendingSet.add(route);
      }
    }
    this.flushSubscribeQueue();
  }

  flushSubscribeQueue() {
    if (this.subscribeTimer) return;

    while (
      this.established &&
      !this.stopped &&
      this.ws?.readyState === 1 &&
      this.pendingSubscribes.length > 0
    ) {
      const batch = this.pendingSubscribes.splice(0, this.subscribeBatchSize);
      for (const route of batch) {
        const channel = `${CHANNEL_PREFIX}${route}`;
        this.logger?.debug(`${this.shardPrefix}Subscribing to Pusher channel ${channel}`);
        if (
          this.sendJson({
            event: 'pusher:subscribe',
            data: {
              auth: '',
              channel,
            },
          })
        ) {
          this.subscribedRoutes.add(route);
        }
      }

      if (this.pendingSubscribes.length > 0 && this.subscribeBatchDelayMs > 0) {
        this.subscribeTimer = setTimeout(() => {
          this.subscribeTimer = null;
          this.flushSubscribeQueue();
        }, this.subscribeBatchDelayMs);
        this.subscribeTimer.unref?.();
        return;
      }
    }
  }

  subscribeRoutes() {
    this.clearSubscribeTimer();
    this.pendingSubscribes = [];
    this.subscribedRoutes.clear();
    if (this.routes.length === 0) return;

    this.logger?.info(
      `${this.shardPrefix}Subscribing to ${this.routes.length} Pusher channel(s)`
    );
    this.enqueueSubscribes(this.routes);
  }

  setRoutes(nextRoutes) {
    const normalized = normalizeRoutes(nextRoutes);
    const oldSet = new Set(this.routes);
    const nextSet = new Set(normalized);

    const toRemove = this.routes.filter((r) => !nextSet.has(r));
    const toAdd = normalized.filter((r) => !oldSet.has(r));
    this.routes = normalized;

    if (toRemove.length > 0) {
      const removeSet = new Set(toRemove);
      this.pendingSubscribes = this.pendingSubscribes.filter((r) => !removeSet.has(r));
      for (const route of toRemove) {
        if (this.subscribedRoutes.delete(route) && this.established) {
          const channel = `${CHANNEL_PREFIX}${route}`;
          this.logger?.debug(`${this.shardPrefix}Unsubscribing from Pusher channel ${channel}`);
          this.sendJson({
            event: 'pusher:unsubscribe',
            data: { channel },
          });
        }
      }
    }

    if (this.established && toAdd.length > 0) {
      this.logger?.info(
        `${this.shardPrefix}Dynamically subscribing to ${toAdd.length} new Pusher channel(s)`
      );
      this.enqueueSubscribes(toAdd);
    }
  }

  handleMessage(rawData) {
    const text =
      typeof rawData === 'string'
        ? rawData
        : rawData instanceof ArrayBuffer
          ? Buffer.from(rawData).toString('utf8')
          : ArrayBuffer.isView(rawData)
            ? Buffer.from(rawData.buffer, rawData.byteOffset, rawData.byteLength).toString('utf8')
            : String(rawData);

    const msg = parseJsonMaybe(text);
    if (!msg || typeof msg !== 'object' || typeof msg.event !== 'string') {
      this.logger?.debug(`${this.shardPrefix}Ignoring non-JSON or malformed Pusher message`);
      return;
    }

    const eventName = msg.event;
    if (eventName === 'pusher:connection_established') {
      this.reconnectAttempt = 0;
      this.established = true;
      const data = parseJsonMaybe(msg.data) || {};
      const activityTimeout = Number(data.activity_timeout);
      this.logger?.info(
        `${this.shardPrefix}Connected to MyRapid Pusher (socket_id=${data.socket_id ?? 'unknown'}, activity_timeout=${
          Number.isFinite(activityTimeout) ? activityTimeout : DEFAULT_ACTIVITY_TIMEOUT_S
        }s)`
      );
      this.startHeartbeat(activityTimeout);
      this.subscribeRoutes();
      return;
    }

    if (eventName === 'pusher:pong') {
      this.clearPongWatchdog();
      this.logger?.debug(`${this.shardPrefix}Received pusher:pong`);
      return;
    }

    if (eventName === 'pusher:ping') {
      this.sendJson({ event: 'pusher:pong', data: {} });
      return;
    }

    if (eventName === 'pusher_internal:subscription_succeeded') {
      this.logger?.debug(`${this.shardPrefix}Subscribed to ${msg.channel ?? 'channel'}`);
      return;
    }

    if (eventName === 'pusher:error') {
      const errData = parseJsonMaybe(msg.data);
      this.logger?.warn(`${this.shardPrefix}Pusher protocol error`, errData ?? msg.data);
      return;
    }

    if (eventName === 'avl.data') {
      this.clearPongWatchdog();
      const payload = parseJsonMaybe(msg.data);
      if (!payload || typeof payload !== 'object') {
        this.logger?.debug(`${this.shardPrefix}Dropping malformed avl.data payload`);
        return;
      }
      const channel = typeof msg.channel === 'string' ? msg.channel : '';
      const channelRoute = channel.startsWith(CHANNEL_PREFIX)
        ? channel.slice(CHANNEL_PREFIX.length)
        : '';
      this.onAvlData?.(payload, channelRoute);
    }
  }

  handleSocketEnd(socket, reason) {
    if (this.closedSockets.has(socket)) return;
    this.closedSockets.add(socket);

    if (this.ws === socket) {
      this.ws = null;
    }
    this.established = false;
    this.pendingSubscribes = [];
    this.subscribedRoutes.clear();
    this.clearTimers();
    this.clearSubscribeTimer();

    if (this.stopped) return;
    this.scheduleReconnect(reason);
  }

  scheduleReconnect(reason) {
    if (this.stopped || this.reconnectTimer) return;

    const expDelay = Math.min(
      this.maxReconnectDelayMs,
      this.baseReconnectDelayMs * 2 ** this.reconnectAttempt
    );
    const jitter = Math.floor(Math.random() * expDelay * 0.25);
    const delayMs = expDelay + jitter;
    this.reconnectAttempt += 1;

    this.logger?.warn(
      `${this.shardPrefix}Pusher disconnected (${reason || 'closed'}); reconnecting in ${delayMs}ms (attempt ${this.reconnectAttempt})`
    );
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (!this.stopped) {
        this.connect();
      }
    }, delayMs);
    this.reconnectTimer.unref?.();
  }

  connect() {
    if (this.stopped) return;

    let socket;
    try {
      this.logger?.info(`${this.shardPrefix}Connecting to MyRapid Pusher WebSocket: ${this.url}`);
      socket = new this.WebSocketImpl(this.url, {
        headers: {
          Origin: this.origin,
        },
      });
    } catch (err) {
      this.logger?.error(`${this.shardPrefix}WebSocket constructor failed: ${err.message}`);
      this.scheduleReconnect('constructor_error');
      return;
    }

    this.ws = socket;

    socket.addEventListener('open', () => {
      if (this.ws !== socket || this.stopped) return;
      this.logger?.debug(`${this.shardPrefix}WebSocket transport open; awaiting pusher:connection_established`);
    });

    socket.addEventListener('message', (event) => {
      if (this.ws !== socket || this.stopped) return;
      this.handleMessage(event.data);
    });

    socket.addEventListener('error', (event) => {
      if (this.stopped) return;
      const errMsg = event?.error?.message || event?.message || 'websocket_error';
      this.logger?.warn(`${this.shardPrefix}Pusher WebSocket error: ${errMsg}`);
      // Node's WebSocket emits 'error' before 'close'; close is guaranteed on failure,
      // and handleSocketEnd deduplicates if both fire.
      if (socket.readyState === 3) {
        this.handleSocketEnd(socket, errMsg);
      }
    });

    socket.addEventListener('close', (event) => {
      const reason = event?.reason || `code_${event?.code ?? 'unknown'}`;
      this.handleSocketEnd(socket, reason);
    });
  }
}

export class PusherPool {
  constructor({
    url,
    origin,
    routes = [],
    maxChannelsPerSocket = 100,
    subscribeBatchSize = 20,
    subscribeBatchDelayMs = 100,
    onAvlData,
    logger = null,
    baseReconnectDelayMs = 1000,
    maxReconnectDelayMs = 30_000,
    pongTimeoutMs = 15_000,
    heartbeatIntervalMs = null,
    WebSocketImpl = globalThis.WebSocket,
  }) {
    this.url = url;
    this.origin = origin;
    this.maxChannelsPerSocket = Math.max(1, Number(maxChannelsPerSocket) || 100);
    this.subscribeBatchSize = Math.max(1, Number(subscribeBatchSize) || 20);
    this.subscribeBatchDelayMs = Math.max(0, Number(subscribeBatchDelayMs) || 0);
    this.onAvlData = onAvlData;
    this.logger = logger;
    this.baseReconnectDelayMs = baseReconnectDelayMs;
    this.maxReconnectDelayMs = maxReconnectDelayMs;
    this.pongTimeoutMs = pongTimeoutMs;
    this.heartbeatIntervalMs = heartbeatIntervalMs;
    this.WebSocketImpl = WebSocketImpl;

    this.nextShardId = 0;
    this.started = false;
    this.clients = [];

    const initialRoutes = normalizeRoutes(routes);
    for (let i = 0; i < initialRoutes.length; i += this.maxChannelsPerSocket) {
      this.clients.push(this.createClient(initialRoutes.slice(i, i + this.maxChannelsPerSocket)));
    }
  }

  get shardCount() {
    return this.clients.length;
  }

  get routeCount() {
    let total = 0;
    for (const client of this.clients) {
      total += client.routes.length;
    }
    return total;
  }

  createClient(routes) {
    this.nextShardId += 1;
    return new PusherClient({
      url: this.url,
      origin: this.origin,
      routes,
      onAvlData: this.onAvlData,
      logger: this.logger,
      baseReconnectDelayMs: this.baseReconnectDelayMs,
      maxReconnectDelayMs: this.maxReconnectDelayMs,
      pongTimeoutMs: this.pongTimeoutMs,
      heartbeatIntervalMs: this.heartbeatIntervalMs,
      subscribeBatchSize: this.subscribeBatchSize,
      subscribeBatchDelayMs: this.subscribeBatchDelayMs,
      shardLabel: `shard-${this.nextShardId}`,
      WebSocketImpl: this.WebSocketImpl,
    });
  }

  start() {
    this.started = true;
    for (const client of this.clients) {
      client.start();
    }
  }

  stop() {
    this.started = false;
    for (const client of this.clients) {
      client.stop();
    }
  }

  setRoutes(nextRoutes) {
    const normalized = normalizeRoutes(nextRoutes);
    const nextSet = new Set(normalized);
    const assigned = new Set();
    const activeClients = [];

    for (const client of this.clients) {
      const retained = client.routes.filter((r) => nextSet.has(r));
      if (retained.length === 0) {
        client.stop();
        continue;
      }
      client.setRoutes(retained);
      for (const r of retained) assigned.add(r);
      activeClients.push(client);
    }

    const toAdd = normalized.filter((r) => !assigned.has(r));
    let addIdx = 0;

    for (const client of activeClients) {
      if (addIdx >= toAdd.length) break;
      const room = this.maxChannelsPerSocket - client.routes.length;
      if (room <= 0) continue;
      const slice = toAdd.slice(addIdx, addIdx + room);
      addIdx += slice.length;
      client.setRoutes([...client.routes, ...slice]);
    }

    while (addIdx < toAdd.length) {
      const slice = toAdd.slice(addIdx, addIdx + this.maxChannelsPerSocket);
      addIdx += slice.length;
      const client = this.createClient(slice);
      activeClients.push(client);
      if (this.started) {
        client.start();
      }
    }

    this.clients = activeClients;
  }
}
