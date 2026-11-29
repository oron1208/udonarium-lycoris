import { setZeroTimeout } from '../util/zero-timeout';
import { Connection, ConnectionCallback } from './connection';
import { IPeerContext, PeerContext } from './peer-context';
import { Logger } from '../util/logger';
import { RoomBeacon, defaultSignalingUrl } from './room-beacon';

/** How a room is carried: through the server, which is the default, or from member to member over SkyWay. */
export type RoomTransport = 'relay' | 'p2p' | 'signaling';
export type ListedPeer = { peerId: string, transport: RoomTransport };

const TRANSPORT_OF_MODE: { [mode: string]: RoomTransport } = {
  'websocket-relay': 'relay', skyway2023: 'p2p', 'websocket-signaling': 'signaling',
};
const MODE_OF_TRANSPORT: { [transport: string]: string } = {
  relay: 'websocket-relay', p2p: 'skyway2023', signaling: 'websocket-signaling',
};
const ROOM_TRANSPORTS_KEY = 'udonarium.roomTransports.v1';
const ROOM_TRANSPORTS_MAX = 200;
// When SkyWay gave no answer to the look for P2P rooms, the lobby is not made to wait for it again before then.
const P2P_LOOK_KEY = 'udonarium.p2pLookNotBefore.v1';
const P2P_LOOK_AGAIN_MS = 5 * 60 * 1000;
// How long a room may take to open over SkyWay before the client gives up on it.
const P2P_OPEN_LIMIT_MS = 15000;
// A room that is only joined may fail over SkyWay at once while the list is out of date and the room is carried the
// other way. The server's word is given this long to arrive first.
const P2P_CORRECTION_GRACE_MS = 2000;

type QueueItem = { data: any, sendTo: string };
type ConnectionClass = new (...args: any[]) => Connection;

const unknownContext = PeerContext.parse('???');

/** What a room's way of being carried is called in the lobby. */
export function transportLabel(transport: string): string {
  return transport === 'p2p' ? 'P2P' : transport === 'signaling' ? 'シグナリング' : transport === 'relay' ? 'サーバー通信' : '';
}

export class Network {
  private static _instance: Network
  static get instance(): Network {
    if (!Network._instance) Network._instance = new Network();
    return Network._instance;
  }

  get peerId(): string { return this.connection ? this.connection.peerId : unknownContext.peerId; }
  get peerIds(): string[] { return this.connection ? this.connection.peerIds.concat() : []; }

  get peerContexts(): IPeerContext[] { return this.connection ? this.connection.peerContexts.concat() : []; }
  get peerContext(): IPeerContext { return this.connection ? this.connection.peerContext : unknownContext; }

  get isOpen(): boolean { return this.connection && this.connection.peerContext ? this.connection.peerContext.isOpen : false; }

  readonly callback: ConnectionCallback = new ConnectionCallback();
  /** How this client is connected right now: by its room's own way, or '' when it is not connected. */
  get transport(): string { return this.currentTransport; }
  get bandwidthUsage(): number { return this.connection ? this.connection.bandwidthUsage : 0; }

  private key: string = '';
  private signalingUrl: string = '';
  private iceServers: RTCIceServer[] = [];
  private config: any = {};
  private connectionClassPromise!: Promise<ConnectionClass>;
  private connectionClass!: ConnectionClass;
  private connection!: Connection;

  private queue: Set<QueueItem> = new Set();
  private sendInterval: number = null;
  private sendCallback = () => { this.sendQueue(); }
  private callbackUnload: any = (e) => { this.close(); };
  private currentTransport = '';
  // How the rooms this client has seen are carried, by room. A reconnection takes the room's own way, after a reload too.
  private roomTransports = new Map<string, RoomTransport>(readStoredRoomTransports());
  private beacon: RoomBeacon = null;
  private lastCorrection: { room: string, transport: RoomTransport, at: number } = null;
  // The P2P room that is being opened, and the timer that waits for it.
  private p2pWatch: { connection: Connection, made: boolean, grace?: boolean, reason?: string } = null;
  private p2pWatchTimer: any = null;
  private p2pLookNote = '';

  private constructor() {
    Logger.debug('Network ready...');
  }

  configure(config: any) {
    this.config = config || {};
  }

  open(peerId?: string)
  open(userId: string, roomId: string, roomName: string, password: string)
  open(userId: string, roomId: string, roomName: string, password: string, transport: RoomTransport)
  open(userId: string, roomId: string, roomName: string, password: string, transport: RoomTransport, made: boolean)
  open(...args: any[]) {
    this.clearP2pWatch();
    if (this.connectionClassPromise || (this.connection && this.connection.peerContext)) {
      Logger.warn('It is already opened.');
      this.close();
    }

    this.openAsync.apply(this, args);
  }

  private async openAsync(...args: any[]) {
    // A room says how it is carried. A new room says so when it is made.
    const transport = this.resolveTransport(args);
    const promise = this.dynamicImport(MODE_OF_TRANSPORT[transport]);
    this.connectionClassPromise = promise;
    this.connectionClass = await promise;
    if (this.connectionClassPromise !== promise) return;

    Logger.debug('Network open...', args, transport);
    this.currentTransport = transport;
    if (args.length >= 4) this.rememberRoomTransport(args[1], args[2], transport);
    this.connection = this.initializeConnection();
    this.closeBeacon();
    this.connection.open.apply(this.connection, args.slice(0, 4));
    this.openBeacon(transport);
    // A room made as P2P may be shut out on this line. The sixth argument says that the room is this person's own.
    if (transport === 'p2p' && this.roomTransportIsOptional) this.watchP2p(this.connection, !!args[5]);

    window.addEventListener('unload', this.callbackUnload, false);
  }

  connectionClose(){//円柱デバッグ
    this.clearP2pWatch();
    this.closeBeacon();
    if (this.connection) this.connection.close();
    this.connection = null;
    this.connectionClassPromise = null;
    this.currentTransport = '';
    window.removeEventListener('unload', this.callbackUnload, false);
    Logger.debug('Network close...円柱');
 }

  private close() {
    this.clearP2pWatch();
    this.closeBeacon();
    if (this.connection) this.connection.close();
    this.connection = null;
    this.connectionClassPromise = null;
    this.currentTransport = '';
    window.removeEventListener('unload', this.callbackUnload, false);
    Logger.debug('Network close...');
  }

  connect(peerId: string): boolean {
    if (this.connection) return this.connection.connect(peerId);
    return false;
  }

  disconnect(peerId: string) {
    if (!this.connection) return;
    if (this.connection.disconnect(peerId)) {
      Logger.debug('<disconnectPeer()> Peer:' + peerId);
      this.disconnect(peerId);
    }
  }

  send(data: any, sendTo?: string) {
    this.queue.add({ data: data, sendTo: sendTo });
    if (this.sendInterval === null) {
      this.sendInterval = setZeroTimeout(this.sendCallback);
    }
  }

  private sendQueue() {
    let broadcast: any[] = [];
    let unicast: { [sendTo: string]: any[] } = {};
    let echocast: any[] = [];

    let loopCount = this.queue.size < 128 ? this.queue.size : 128;
    for (let item of this.queue) {
      if (loopCount <= 0) break;
      loopCount--;
      this.queue.delete(item);
      if (item.sendTo == null) {
        broadcast.push(item.data);
      } else if (item.sendTo === this.peerId) {
        echocast.push(item.data);
      } else {
        if (!(item.sendTo in unicast)) unicast[item.sendTo] = [];
        unicast[item.sendTo].push(item.data);
      }
    }

    // できるだけ一纏めにして送る
    if (this.connection) {
      if (broadcast.length) this.connection.send(broadcast);
      for (let sendTo in unicast) this.connection.send(unicast[sendTo], sendTo);
    }

    // 自分自身への送信
    if (this.callback.onData) {
      this.callback.onData(null, broadcast);
      this.callback.onData(this.peerId, echocast);
    }

    if (0 < this.queue.size) {
      this.sendInterval = setZeroTimeout(this.sendCallback);
    } else {
      this.sendInterval = null;
    }
  }

  setApiKey(key: string) {
    if (this.key !== key) Logger.debug('Key Change');
    this.key = key;
  }

  setSignalingUrl(url: string) {
    if (this.signalingUrl !== url) Logger.debug('Signaling URL Change');
    this.signalingUrl = url;
  }

  setIceServers(iceServers: RTCIceServer[]) {
    this.iceServers = iceServers || [];
  }

  listAllPeers(): Promise<string[]> {
    return this.connection ? this.connection.listAllPeers() : Promise.resolve([]);
  }

  forceResync(): boolean {
    if (this.connection && this.connection.forceResync) return this.connection.forceResync();
    return false;
  }

  manualSaveSnapshot(): boolean {
    if (this.connection && this.connection.manualSaveSnapshot) return this.connection.manualSaveSnapshot();
    return false;
  }

  /** Rooms may choose how they are carried where server communication is the default. */
  get roomTransportIsOptional(): boolean { return this.configuredMode() === 'websocket-relay'; }

  /** A new room may choose P2P once the server has said that it issues SkyWay tokens. */
  get peerToPeerAvailable(): boolean {
    return this.roomTransportIsOptional && !!(this.connection && (this.connection as any).p2pAvailable);
  }

  /** True when SkyWay did not answer the last look, and the time to look again has not come. */
  get peerToPeerLookDelayed(): boolean { return Date.now() < this.p2pLookNotBefore(); }

  /** True while a P2P room is being opened and SkyWay has not answered yet. Network itself gives up on it in time. */
  get peerToPeerOpening(): boolean { return !!this.p2pWatch; }

  /** What the lobby is told when P2P rooms could not be looked for. */
  get peerToPeerLookNote(): string { return this.p2pLookNote; }

  /** Every member the lobby can find, with the way its room is carried. */
  async listLobby(): Promise<ListedPeer[]> {
    const listed: ListedPeer[] = [];
    const seen = new Set<string>();
    const take = (peerId: string, transport: RoomTransport) => {
      const context = PeerContext.parse(peerId);
      if (!context.isRoom || seen.has(peerId)) return;
      seen.add(peerId);
      listed.push({ peerId, transport });
      this.rememberRoomTransport(context.roomId, context.roomName, transport);
    };
    // The server's own list says how each room is carried.
    const p2pPeerIds: string[] = (this.connection && (this.connection as any).p2pPeerIds) || [];
    const carriedHere: RoomTransport = this.roomTransportIsOptional ? 'relay' : this.defaultTransport();
    for (const peerId of await this.listAllPeers()) take(peerId, p2pPeerIds.includes(peerId) ? 'p2p' : carriedHere);
    // Rooms made as P2P rooms by clients that do not announce themselves on this server. When SkyWay does not
    // answer, the lobby is not made to wait for it again for a while.
    this.p2pLookNote = '';
    if (this.peerToPeerAvailable && this.peerToPeerLookDelayed) {
      this.p2pLookNote = '先ほど SkyWay に接続できなかったため、P2P の部屋は探していません。しばらくしてから「一覧を更新」してください。';
    } else if (this.peerToPeerAvailable) {
      const elsewhere = await this.listPeerToPeerLobby();
      if (elsewhere) {
        this.rememberP2pLook(0);
        for (const peerId of elsewhere) take(peerId, 'p2p');
      } else {
        this.rememberP2pLook(Date.now() + P2P_LOOK_AGAIN_MS);
        this.p2pLookNote = 'SkyWay に接続できなかったため、P2P の部屋は探せませんでした。しばらくしてから「一覧を更新」してください。';
      }
    }
    return listed;
  }

  /** Rooms seen in SkyWay's own lobbies. A context is made for the look alone; no room is joined.
   *  Null when SkyWay gave no answer: the look failed, or ran out of time. */
  private async listPeerToPeerLobby(): Promise<string[] | null> {
    let facade: any = null;
    let timer: any = null;
    try {
      const { SkyWayFacade } = await import('./skyway2023/skyway-facade');
      facade = new SkyWayFacade();
      facade.url = this.config?.backend?.url || '';
      const opening = facade.open(PeerContext.create(PeerContext.generateId()));
      const looking = (async () => {
        await opening;
        // An open that ends without the peer being open is SkyWay refusing, not a lobby without P2P rooms.
        return facade.isOpen ? await facade.listAllPeers() : null;
      })();
      return await Promise.race([looking, new Promise<string[] | null>(resolve => { timer = setTimeout(() => resolve(null), 10000); })]);
    } catch (error) {
      Logger.warn('P2P rooms could not be listed', error);
      return null;
    } finally {
      if (timer != null) clearTimeout(timer);
      // An open that is still on its way stops at its next step once the facade is closed.
      if (facade) await facade.close().catch(error => Logger.warn('P2P lobby lookup could not be closed', error));
    }
  }

  private configuredMode(): string { return this.config?.backend?.mode || 'skyway2023'; }

  private defaultTransport(): RoomTransport { return TRANSPORT_OF_MODE[this.configuredMode()] || 'p2p'; }

  /** The way to open: a room is carried the way it says, otherwise the configured way is taken. */
  private resolveTransport(args: any[]): RoomTransport {
    if (args.length < 4) return this.defaultTransport();
    // What is asked for comes first. Otherwise a room is carried the way it is known to be; a choice only
    // exists where server communication is the default.
    const asked: RoomTransport = this.roomTransportIsOptional && isTransport(args[4]) ? args[4] : null;
    const known = this.roomTransportIsOptional ? this.roomTransports.get(args[1] + args[2]) : undefined;
    const chosen = asked || (isTransport(known) ? known : null);
    return chosen || this.defaultTransport();
  }

  private rememberRoomTransport(roomId: string, roomName: string, transport: RoomTransport) {
    if (!roomId || !isTransport(transport)) return;
    const key = roomId + roomName;
    if (this.roomTransports.get(key) === transport) return;
    this.roomTransports.delete(key);
    this.roomTransports.set(key, transport);
    while (ROOM_TRANSPORTS_MAX < this.roomTransports.size) this.roomTransports.delete(this.roomTransports.keys().next().value);
    try {
      localStorage.setItem(ROOM_TRANSPORTS_KEY, JSON.stringify(Object.fromEntries(this.roomTransports)));
    } catch (_) { }
  }

  /** The lobby's list was out of date and the room is carried the other way. Join it the way it is carried. */
  private followRoomTransport(errorObject: any): boolean {
    const carried: RoomTransport = errorObject?.transport === 'p2p' ? 'p2p' : errorObject?.transport === 'relay' ? 'relay' : null;
    const context = this.connection && this.connection.peerContext;
    if (!carried || !context || !context.isRoom || carried === this.currentTransport) return false;
    // The server saying the same thing again at once would be a loop; the error is shown instead.
    const now = Date.now();
    const room = context.roomId + context.roomName;
    if (this.lastCorrection && this.lastCorrection.room === room && this.lastCorrection.transport === carried
      && now - this.lastCorrection.at < 15000) return false;
    this.lastCorrection = { room, transport: carried, at: now };
    this.open(context.userId, context.roomId, context.roomName, context.password, carried);
    return true;
  }

  /** SkyWay may be shut out on this line, by security software or a strict network. The P2P room being opened is
   *  watched: if it fails, or does not open in time, a room of one's own is opened again by the server. A room that
   *  is only being joined is carried by SkyWay for its members and cannot be entered another way, so the person is
   *  told and brought back to the lobby. */
  private watchP2p(connection: Connection, made: boolean) {
    this.clearP2pWatch();
    this.p2pWatch = { connection, made };
    this.p2pWatchTimer = setTimeout(() => this.giveUpP2p('no-answer'), P2P_OPEN_LIMIT_MS);
  }

  private clearP2pWatch() {
    if (this.p2pWatchTimer != null) clearTimeout(this.p2pWatchTimer);
    this.p2pWatchTimer = null;
    this.p2pWatch = null;
  }

  private giveUpP2p(reason: string): boolean {
    const watch = this.p2pWatch;
    const context = watch ? watch.connection.peerContext : null;
    if (!watch || watch.connection !== this.connection || !context || !context.isRoom || context.isOpen) return false;
    if (reason !== 'no-answer' && !watch.made && !watch.grace) {
      // The server may yet say that the room is carried the other way. The error is kept back until then.
      watch.grace = true;
      watch.reason = reason;
      if (this.p2pWatchTimer != null) clearTimeout(this.p2pWatchTimer);
      this.p2pWatchTimer = setTimeout(() => this.giveUpP2p('no-answer'), P2P_CORRECTION_GRACE_MS);
      return true;
    }
    this.clearP2pWatch();
    const why = watch.reason || reason;
    Logger.warn(`P2P could not be opened (${why}).`, context.peerId);
    if (watch.made && this.roomTransportIsOptional) {
      // Nobody is in the room yet, so the server may carry it.
      this.open(context.userId, context.roomId, context.roomName, context.password, 'relay');
      if (this.callback.onShutOut) this.callback.onShutOut(context, true, why);
      return true;
    }
    this.open();
    if (this.callback.onShutOut) this.callback.onShutOut(context, false, why);
    return true;
  }

  private p2pLookNotBefore(): number {
    try { return Number(localStorage.getItem(P2P_LOOK_KEY) || 0) || 0; } catch (_) { return 0; }
  }

  private rememberP2pLook(notBefore: number) {
    try {
      if (notBefore) localStorage.setItem(P2P_LOOK_KEY, String(notBefore));
      else localStorage.removeItem(P2P_LOOK_KEY);
    } catch (_) { }
  }

  // A P2P room is carried by SkyWay, but found in the server's lobby.
  private openBeacon(transport: RoomTransport) {
    const peerId = this.connection && this.connection.peerContext ? this.connection.peerContext.peerId : '';
    if (transport !== 'p2p' || !this.roomTransportIsOptional || !peerId || peerId === '???') return;
    this.beacon = new RoomBeacon(this.config?.backend?.url || this.signalingUrl || defaultSignalingUrl(), peerId, message => this.followRoomTransport(message));
    this.beacon.open();
  }

  private closeBeacon() {
    if (!this.beacon) return;
    this.beacon.close();
    this.beacon = null;
  }

  private initializeConnection(): Connection {
    // 通信方式だけ最新版ユドナリウムのSkyWay 2023(P2P)へ戻す。
    // リコリス側の卓改造/サーバー保存APIは残す。
    let store: Connection = new this.connectionClass();
    if (store.configure) store.configure(this.config);
    if (store.setApiKey) store.setApiKey(this.key);
    if (store.setSignalingUrl) store.setSignalingUrl(this.config?.backend?.url || this.signalingUrl);
    if (store.setIceServers) store.setIceServers(this.iceServers);

    store.callback.onOpen = (peerId) => {
      if (this.p2pWatch && this.p2pWatch.connection === store) this.clearP2pWatch();
      if (this.callback.onOpen) this.callback.onOpen(peerId);
    }
    store.callback.onClose = (peerId) => { if (this.callback.onClose) this.callback.onClose(peerId); }
    store.callback.onConnect = (peerId) => { if (this.callback.onConnect) this.callback.onConnect(peerId); }
    store.callback.onDisconnect = (peerId) => { if (this.callback.onDisconnect) this.callback.onDisconnect(peerId); }
    store.callback.onData = (peerId, data: any[]) => { if (this.callback.onData) this.callback.onData(peerId, data); }
    store.callback.onError = (peerId, errorType, errorMessage, errorObject) => {
      if (errorType === 'transport-mismatch' && this.followRoomTransport(errorObject)) return;
      if (this.p2pWatch && this.p2pWatch.connection === store && this.giveUpP2p(errorType)) return;
      if (this.callback.onError) this.callback.onError(peerId, errorType, errorMessage, errorObject);
    }
    store.callback.onPeerUnstable = (peerId, health) => { if (this.callback.onPeerUnstable) this.callback.onPeerUnstable(peerId, health); }

    if (0 < this.queue.size && this.sendInterval === null) this.sendInterval = setZeroTimeout(this.sendCallback);

    return store;
  }

  private async dynamicImport(mode: string = ''): Promise<ConnectionClass> {
    switch (mode) {
      case 'websocket-relay':
        return (await import(
          /* webpackChunkName: "lib/backend/websocket-relay-connection" */
          './websocket-relay-connection')
        ).WebSocketRelayConnection;
      case 'websocket-signaling':
        return (await import(
          /* webpackChunkName: "lib/backend/websocket-signaling-connection" */
          './websocket-signaling-connection')
        ).WebSocketSignalingConnection;
      case 'skyway2023':
      default:
        return (await import(
          /* webpackChunkName: "lib/backend/skyway2023/skyway-connection" */
          './skyway2023/skyway-connection')
        ).SkyWayConnection;
    }
  }
}

function isTransport(value: any): value is RoomTransport {
  return value === 'relay' || value === 'p2p' || value === 'signaling';
}

function readStoredRoomTransports(): [string, RoomTransport][] {
  try {
    const stored = JSON.parse(localStorage.getItem(ROOM_TRANSPORTS_KEY) || '{}');
    return Object.keys(stored).filter(room => isTransport(stored[room])).map(room => [room, stored[room]]);
  } catch (_) {
    return [];
  }
}
