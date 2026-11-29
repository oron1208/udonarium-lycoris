import { Component, OnDestroy, OnInit, ChangeDetectionStrategy, ChangeDetectorRef } from '@angular/core';
import { Logger } from '../../class/core/system/util/logger';

import { ObjectStore } from '@udonarium/core/synchronize-object/object-store';
import { PeerContext } from '@udonarium/core/system/network/peer-context';
import { EventSystem, Network, RoomTransport, transportLabel } from '@udonarium/core/system';
import { PeerCursor } from '@udonarium/peer-cursor';
import { GameCharacter } from '@udonarium/game-character';
import { GameCharacterGroup } from '@udonarium/game-character-group';
import { RangeArea } from '@udonarium/range';
import { TextNote } from '@udonarium/text-note';
import { DiceSymbol } from '@udonarium/dice-symbol';
import { GameTableMask } from '@udonarium/game-table-mask';
import { Terrain } from '@udonarium/terrain';
import { TabletopObject } from '@udonarium/tabletop-object';
import { TableSelecter } from '@udonarium/table-selecter';

import { PasswordCheckComponent } from 'component/password-check/password-check.component';
import { RoomSettingComponent } from 'component/room-setting/room-setting.component';
import { ModalService } from 'service/modal.service';
import { PanelService } from 'service/panel.service';

@Component({
    selector: 'lobby',
    templateUrl: './lobby.component.html',
    styleUrls: ['./lobby.component.css'],
    changeDetection: ChangeDetectionStrategy.Eager,
    standalone: false
})
export class LobbyComponent implements OnInit, OnDestroy {
  initialMediaBundleEnabled = (() => {
    try { return localStorage.getItem('udonarium.initialMediaBundle.enabled.v1') === '1'; } catch (_) { return false; }
  })();

  rooms: { alias: string, roomName: string, peerContexts: PeerContext[], isSavedEmptyRoom?: boolean, transport: RoomTransport }[] = [];
  transportLabel = transportLabel;

  isReloading: boolean = false;
  // Said when the lobby could not look for P2P rooms because SkyWay gave no answer.
  p2pLookNote = '';

  help: string = '「一覧を更新」ボタンを押すと接続可能なルーム一覧を表示します。';

  get currentRoom(): string { return Network.peerContext.roomId };
  get peerId(): string { return Network.peerId; }
  get isConnected(): boolean {
    return Network.peerIds.length <= 1 ? false : true;
  }

  get myPeer(): PeerCursor { return PeerCursor.myCursor; }

  get currentTransport(): string { return Network.transport; }
  get currentTransportLabel(): string { return transportLabel(Network.transport); }

  constructor(
    private panelService: PanelService,
    private modalService: ModalService,
    private changeDetector: ChangeDetectorRef
  ) { }

  ngOnInit() {
    Promise.resolve().then(() => this.changeTitle());
    EventSystem.register(this)
      .on('OPEN_NETWORK', event => {
        this.changeTitle();
      })
      .on('CONNECT_PEER', event => {
        this.changeTitle();
      });
    this.reload();
  }

  private changeTitle() {
    this.modalService.title = this.panelService.title = 'ロビー';
    if (Network.peerContext.roomName.length) {
      this.modalService.title = this.panelService.title = '＜' + Network.peerContext.roomName + '/' + Network.peerContext.roomId + '＞'
    }
  }

  ngOnDestroy() {
    EventSystem.unregister(this);
  }

  async reload() {
    this.isReloading = true;
    this.help = '検索中...';
    this.rooms = [];
    let peersOfroom: { [room: string]: { peerContexts: PeerContext[], transport: RoomTransport } } = {};
    const listedRooms = await Network.listLobby();
    this.p2pLookNote = Network.peerToPeerLookNote;
    for (let listed of listedRooms) {
      let context = PeerContext.parse(listed.peerId);
      let alias = context.roomId + context.roomName;
      if (!(alias in peersOfroom)) {
        peersOfroom[alias] = { peerContexts: [], transport: listed.transport };
      }
      peersOfroom[alias].peerContexts.push(context);
    }
    for (let alias in peersOfroom) {
      this.rooms.push({ alias: alias, roomName: peersOfroom[alias].peerContexts[0].roomName, peerContexts: peersOfroom[alias].peerContexts, transport: peersOfroom[alias].transport, isSavedEmptyRoom: peersOfroom[alias].peerContexts.every(context => this.isSavedEmptyRoomContext(context)) });
    }
    this.rooms.sort((a, b) => {
      if (a.alias < b.alias) return -1;
      if (a.alias > b.alias) return 1;
      return 0;
    });
    this.help = '接続可能なルームが見つかりませんでした。「新しいルームを作成する」で新規ルームを作成できます。';
    this.isReloading = false;
    // zoneless: await完了後はCDが走らないため、一覧の更新を明示的にスケジュールする
    this.changeDetector.markForCheck();
  }

  async connect(peerContexts: PeerContext[]) {
    let context = peerContexts[0];
    let password = '';

    if (context.hasPassword) {
      password = await this.modalService.open<string>(PasswordCheckComponent, { peerId: context.peerId, title: `${context.roomName}/${context.roomId}` });
      if (password == null) password = '';
      this.myPeer.reConnectPass = password;
    }

    if (!context.verifyPassword(password)) return;

    // 部屋に入る前に、ロビー状態で作成されたコマ等をクリーンアップする
    // （ユドナリウム公式の「部屋未作成時にコマを作ると別の部屋に引き継がれる」現象の修正）
    this.cleanupTabletopObjectsBeforeJoin();
    TableSelecter.instance.resetForRoomJoin();

    let userId = Network.peerContext ? Network.peerContext.userId : PeerContext.generateId();
    // The room is entered the way it is carried, which the list says.
    let transport = this.rooms.find(room => room.peerContexts === peerContexts)?.transport || 'relay';
    Network.open(userId, context.roomId, context.roomName, password, transport);
    PeerCursor.myCursor.peerId = Network.peerId;

    let triedPeer: string[] = [];
    EventSystem.register(triedPeer)
      .on('OPEN_NETWORK', event => {
        Logger.debug('LobbyComponent OPEN_PEER', event.data.peerId);
        EventSystem.unregister(triedPeer);
        ObjectStore.instance.clearDeleteHistory();
        if (peerContexts.every(context => this.isSavedEmptyRoomContext(context))) {
          this.modalService.resolve();
          return;
        }
        for (let context of peerContexts) {
          Network.connect(context.peerId);
        }
        EventSystem.register(triedPeer)
          .on('CONNECT_PEER', event => {
            Logger.debug('接続成功！', event.data.peerId);
            triedPeer.push(event.data.peerId);
            Logger.debug('接続成功 ' + triedPeer.length + '/' + peerContexts.length);
            if (peerContexts.length <= triedPeer.length) {
              this.resetNetwork();
              EventSystem.unregister(triedPeer);
              this.closeIfConnected();
            }
          })
          .on('DISCONNECT_PEER', event => {
            Logger.warn('接続失敗', event.data.peerId);
            triedPeer.push(event.data.peerId);
            Logger.warn('接続失敗 ' + triedPeer.length + '/' + peerContexts.length);
            if (peerContexts.length <= triedPeer.length) {
              this.resetNetwork();
              EventSystem.unregister(triedPeer);
              this.closeIfConnected();
            }
          });
      });
  }

  private resetNetwork() {
    if (Network.peerContexts.length < 1) {
      Network.open();
      PeerCursor.myCursor.peerId = Network.peerId;
    }
  }

  private closeIfConnected() {
    if (0 < Network.peerContexts.length) this.modalService.resolve();
  }

  private isSavedEmptyRoomContext(context: PeerContext): boolean {
    return context && context.peerId && context.peerId.startsWith('000000');
  }

  async showRoomSetting() {
    await this.modalService.open(RoomSettingComponent, { width: 700, height: 400, left: 0, top: 400 });
    this.reload();
    this.help = '「一覧を更新」ボタンを押すと接続可能なルーム一覧を表示します。';
  }

  /**
   * 部屋入室前に、ロビー状態で作成されたコマ等を破棄する。
   * ユドナリウム公式の「部屋未作成時にコマを作ると別の部屋に引き継がれる」現象の対策。
   * re-connect.component.ts の deleteObject() と同等の処理。
   */
  private cleanupTabletopObjectsBeforeJoin() {
    const cleanupTargets = [
      GameCharacter,
      GameCharacterGroup,
      RangeArea,
      TextNote,
      DiceSymbol,
      GameTableMask,
      Terrain,
    ];
    for (const cls of cleanupTargets) {
      const objects = ObjectStore.instance.getObjects<TabletopObject>(cls as any);
      for (const obj of objects) {
        obj.setLocation('graveyard');
        obj.destroy();
      }
    }
    ObjectStore.instance.clearDeleteHistory();
  }
  toggleInitialMediaBundle(enabled: boolean) {
    this.initialMediaBundleEnabled = !!enabled;
    try { localStorage.setItem('udonarium.initialMediaBundle.enabled.v1', this.initialMediaBundleEnabled ? '1' : '0'); } catch (_) { }
  }

}
