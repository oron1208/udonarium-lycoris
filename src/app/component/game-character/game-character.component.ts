import { animate, keyframes, style, transition, trigger } from '@angular/animations';
import { Logger } from '../../class/core/system/util/logger';
import {
  AfterViewInit,
  ChangeDetectionStrategy,
  ChangeDetectorRef,
  Component,
  ElementRef,
  HostListener,
  Input,
  NgZone,
  OnChanges,
  OnDestroy,
  OnInit,
  ViewChild
} from '@angular/core';
import { GameObject } from '@udonarium/core/synchronize-object/game-object';
import { ImageFile } from '@udonarium/core/file-storage/image-file';
import { ObjectNode } from '@udonarium/core/synchronize-object/object-node';
import { ObjectStore } from '@udonarium/core/synchronize-object/object-store';
import { ChatTabList } from '@udonarium/chat-tab-list';
import { Config } from '@udonarium/config';
import { DiceBot } from '@udonarium/dice-bot';
import { EventSystem, Network } from '@udonarium/core/system';
import { GameCharacter, AutoBuffEntry, AutoBuffOperation } from '@udonarium/game-character';
import { DataElement } from '@udonarium/data-element';
import { GameTable } from '@udonarium/game-table';
import { PresetSound, SoundEffect } from '@udonarium/sound-effect';
import { ChatPaletteComponent } from 'component/chat-palette/chat-palette.component';
import { GameCharacterSheetComponent } from 'component/game-character-sheet/game-character-sheet.component';
import { InputHandler } from 'directive/input-handler';
import { MovableOption } from 'directive/movable.directive';
import { RotableOption } from 'directive/rotable.directive';
import { ContextMenuAction, ContextMenuSeparator, ContextMenuService } from 'service/context-menu.service';
import { ModalService } from 'service/modal.service';
import { MemoEditComponent } from 'component/memo-edit/memo-edit.component';
import { DictPickerComponent } from 'component/dict-picker/dict-picker.component';
import { PanelOption, PanelService } from 'service/panel.service';
import { InitiativeDiceRollerComponent } from 'component/initiative-dice-roller/initiative-dice-roller.component';
import { BatchDiceRollerComponent } from 'component/batch-dice-roller/batch-dice-roller.component';
import { BatchDamagePanelComponent } from 'component/batch-damage-panel/batch-damage-panel.component';
import { PointerDeviceService } from 'service/pointer-device.service';
import { GmModeService } from 'service/gm-mode.service';
import { RemoteControllerComponent } from 'component/remote-controller/remote-controller.component';
import { GameCharacterBuffViewComponent } from 'component/game-character-buff-view/game-character-buff-view.component';
import { findStatusMarkerDefinition, parseStatusMarkerIds, StatusMarkerDefinition } from '@udonarium/status-marker-dictionary';
import { TabletopService } from 'service/tabletop.service';
import { TabletopUndoService } from 'service/tabletop-undo.service';
import { TabletopSelectionService } from 'service/tabletop-selection.service';
import { InitiativeService } from 'service/initiative.service';
import { ChatMessageService } from 'service/chat-message.service';
import { DictionaryService } from 'service/dictionary.service';

@Component({
    selector: 'game-character',
    host: { '[attr.data-identifier]': 'gameCharacter.identifier' },
    templateUrl: './game-character.component.html',
    styleUrls: ['./game-character.component.css'],
    changeDetection: ChangeDetectionStrategy.OnPush,
    animations: [
        trigger('bounceInOut', [
            transition('void => *', [
                animate('600ms ease', keyframes([
                    style({ transform: 'scale3d(0, 0, 0)', offset: 0 }),
                    style({ transform: 'scale3d(1.5, 1.5, 1.5)', offset: 0.5 }),
                    style({ transform: 'scale3d(0.75, 0.75, 0.75)', offset: 0.75 }),
                    style({ transform: 'scale3d(1.125, 1.125, 1.125)', offset: 0.875 }),
                    style({ transform: 'scale3d(1.0, 1.0, 1.0)', offset: 1.0 })
                ]))
            ]),
            transition('* => void', [
                animate(100, style({ transform: 'scale3d(0, 0, 0)' }))
            ])
        ])
    ],
    standalone: false
})
export class GameCharacterComponent implements OnInit, OnDestroy, AfterViewInit, OnChanges {
  private static readonly SIMPLE_VIEW_FULL_STORAGE_KEY = 'udonarium.character.simpleView.full.v1';
  private static simpleViewFullIdentifiers: Set<string> = GameCharacterComponent.loadSimpleViewFullIdentifiers();

  @Input() gameCharacter: GameCharacter = null;
  @Input() is3D: boolean = false;
  @Input() isSimpleView: boolean = false;
  @Input() isFlatMode: boolean = false;
  @Input() isRangeSelected: boolean = false;
  @ViewChild('root') rootElementRef!: ElementRef<HTMLElement>;

  get isLock(): boolean { return this.gameCharacter.isLock; }
  get isCurrentCombatTurn(): boolean {
    return this.initiativeService.isCombatActive &&
      this.initiativeService.getCurrentTurnIdentifier() === this.gameCharacter.identifier;
  }
  get isTurnMarkerVisible(): boolean {
    const tables = ObjectStore.instance.getObjects<GameTable>(GameTable);
    const table = tables.find(t => t.combatActive) || tables.find(t => t.selected) || tables[0];
    return table ? table.combatTurnMarkerVisible : true;
  }
  get turnMarker3dOffset(): number {
    const base = this.gameCharacter.specifyKomaImageFlag
      ? Number(this.gameCharacter.komaImageHeignt || this.size * this.gridSize)
      : this.size * this.gridSize;
    return Math.max(52, base + 24);
  }
  set isLock(isLock: boolean) { this.gameCharacter.isLock = isLock; }

  get name(): string { return this.gameCharacter.name; }
  get size(): number { return this.adjustMinBounds(this.gameCharacter.size); }
  get altitude(): number { return this.gameCharacter.altitude; }
  set altitude(altitude: number) { this.gameCharacter.altitude = altitude; }
  get imageFile(): ImageFile { return this.gameCharacter.imageFile; }
  get rotate(): number { return this.gameCharacter.rotate; }
  set rotate(rotate: number) { this.gameCharacter.rotate = rotate; }
  get roll(): number { return this.gameCharacter.roll; }
  set roll(roll: number) { this.gameCharacter.roll = roll; }
  get isDropShadow(): boolean { return this.gameCharacter.isDropShadow; }
  _showPieceTag: boolean = true;
  _hideFlatCircle: boolean = false;
  get hideFlatCircle(): boolean { return this._hideFlatCircle; }

  /** コマ上ステータスバー（アドバンス）：キャラシートのアドバンスタブで設定したリソースのバーを表示 */
  get statusBarShowValues(): boolean { return this.gameCharacter ? this.gameCharacter.statusBarShowValues !== false : true; }
  get statusBarList(): { label: string; max: number; current: number; percent: number }[] {
    if (!this.gameCharacter || !this.gameCharacter.statusBarEnabled) return [];
    let names: string[] = [];
    try { names = JSON.parse(this.gameCharacter.statusBarResources || '[]'); } catch (_) { names = []; }
    if (!Array.isArray(names)) names = [];
    const list: { label: string; max: number; current: number; percent: number }[] = [];
    for (const name of names) {
      const element = this.gameCharacter.detailDataElement?.getFirstElementByName(String(name));
      if (!element || !element.isNumberResource) continue;
      const max = Number(element.value) || 0;
      const current = Number(element.currentValue) || 0;
      const percent = max > 0 ? Math.max(0, Math.min(100, current / max * 100)) : 0;
      list.push({ label: String(name).charAt(0), max, current, percent });
    }
    return list;
  }
  get shouldShowStatusBar(): boolean {
    return this.isAdvancedRoom && this.canDisplayByRole && !this.isSecretDetailsHidden && this.statusBarList.length > 0;
  }
  // 注意: 名前ラベルは game-character.component と game-table.component (side-name-label) の2箇所で描画されている。
  // gmOnlyコマのフィルタリングは両方で行うこと。詳細は game-table.component.ts の sideLabelCharacters を参照。
  // 「コマの名前タグ」(pieceTag) はコマ本体の3D名前タグのみを制御し、
  // 「横から見た名前ラベル」(side.v1) は卓側の画面端名前一覧のみを制御する（以前は side.v1 が両方を消していたバグを分離）。
  get showSideNameLabel(): boolean { return this._showPieceTag; }
  set isDropShadow(isDropShadow: boolean) { this.gameCharacter.isDropShadow = isDropShadow; }
  // The two switches of the sheet's display tab. They are set here as they are there: the value is kept with the piece.
  get hideInventory(): boolean { return this.gameCharacter.hideInventory; }
  set hideInventory(hidden: boolean) {
    if (this.gameCharacter.hideInventory === hidden) return;
    this.gameCharacter.hideInventory = hidden;
    SoundEffect.play(PresetSound.sweep);
    EventSystem.trigger('UPDATE_INVENTORY', null);
  }
  get nonTalkFlag(): boolean { return this.gameCharacter.nonTalkFlag; }
  set nonTalkFlag(silent: boolean) {
    if (this.gameCharacter.nonTalkFlag === silent) return;
    this.gameCharacter.nonTalkFlag = silent;
    SoundEffect.play(PresetSound.sweep);
  }
  get isAltitudeIndicate(): boolean { return this.gameCharacter.isAltitudeIndicate; }
  set isAltitudeIndicate(isAltitudeIndicate: boolean) { this.gameCharacter.isAltitudeIndicate = isAltitudeIndicate; }
  get visibility(): string { return this.gameCharacter.visibility || 'public'; }
  set visibility(visibility: string) { this.gameCharacter.visibility = visibility; }
  get isGmOnly(): boolean { return this.visibility === 'gmOnly'; }
  get isSecretDetails(): boolean { return !!this.gameCharacter.secretDetails; }
  set isSecretDetails(secret: boolean) { this.gameCharacter.secretDetails = secret; }
  get isSecretDetailsHidden(): boolean { return this.isSecretDetails && !this.gmModeService.isGm; }
  get isAdvancedRoom(): boolean { return this.tabletopService.currentTable?.roomMode === 'advanced'; }
  get isMyPiece(): boolean {
    return this.isAdvancedRoom && (this.hasOwnerId(this.gameCharacter.ownerPeerIds, Network.peerId) || this.hasOwnerId(this.gameCharacter.ownerUserIds, Network.peerContext?.userId));
  }
  get canDisplayByRole(): boolean { return !this.isGmOnly || this.gmModeService.isGm; }
  get canUseVnStageButton(): boolean {
    if (!this.isVnBoardButtonVisible) return false;
    if (!this.gameCharacter || this.gameCharacter.nonTalkFlag) return false;
    if (this.isGmOnly && !this.gmModeService.isGm) return false;
    if (this.isSecretDetailsHidden) return false;
    return true;
  }
  get isSimpleViewForcedFull(): boolean { return GameCharacterComponent.simpleViewFullIdentifiers.has(this.gameCharacter.identifier); }
  get shouldUseFlatIcon(): boolean { return this.isFlatMode; }
  get shouldUseSimpleView(): boolean { return !this.shouldUseFlatIcon && this.isSimpleView && !this.gameCharacter.targeted && !this.isSimpleViewForcedFull; }
  get isTopDownView(): boolean { return !this.isFlatMode && !this.shouldUseSimpleView && !this.shouldUseFlatIcon && this.viewRotateX <= 16; }
  _showTopDownNameLabel: boolean = true;
  _showDirectionMarker: boolean = false;
  get shouldShowTopDownNameTag(): boolean {
    return this.canDisplayByRole && this.isTopDownView && ((0 < this.name.length && this._showTopDownNameLabel) || this.shouldShowStatusBar);
  }
  get shouldShowTopDownIcon(): boolean { return this.isTopDownView; }
  get shouldShowDirectionMarker(): boolean { return this._showDirectionMarker; }
  get canRotateByDirectionMarker(): boolean { return this.isFlatMode && !this.isLock; }
  get directionMarkerTransform(): string {
    const radius = Math.max(this.size * this.gridSize / 2 + 18, 34);
    const direction = this.normalizeAngle((this.rotate || 0) + 90);
    return `translate(-50%, -50%) rotate(${direction}deg) translateX(${radius}px)`;
  }
  get perspectiveAssistTransform(): string {
    return 'translateZ(2.05px)';
  }
  get perspectiveAssistNameTransform(): string {
    return 'translateX(-50%) translateZ(2.2px)';
  }
  get simpleInitial(): string { return (this.name || '?').trim().charAt(0) || '?'; }
  get statusMarkers(): StatusMarkerDefinition[] { return parseStatusMarkerIds(this.gameCharacter.statusMarkerIds).map(id => findStatusMarkerDefinition(id, this.tabletopService.currentTable.statusMarkerDictionary)).filter(marker => !!marker); }

  private foldingBuff: boolean = false;
  private foldingBuffAutoCollapse: boolean = true;
  isVnBoardButtonVisible: boolean = false;
  gridSize: number = 50;
  math = Math;

  viewRotateX = 50;
  viewRotateY = 0;
  viewRotateZ = 10;

  movableOption: MovableOption = {};
  private input: InputHandler = null;

  rotableOption: RotableOption = {};

  private highlightTimer!: NodeJS.Timer;
  private unhighlightTimer!: NodeJS.Timer;
  private animationTimer!: NodeJS.Timer;
  private isDirectionMarkerRotating: boolean = false;
  private directionMarkerRotated: boolean = false;
  private flatIconNaturalWidth: number = 0;
  private flatIconNaturalHeight: number = 0;
  // Table zoom is a CSS 3D transform, not a layout resize. A thumbnail made
  // at the untransformed token size stays blurry at every subsequent zoom.
  // Keep the original source for all token modes, shadows and flash overlays.
  get komaDisplayImageUrl(): string {
    return this.imageFile?.url || '';
  }

  get flatIconImageStyle(): { [key: string]: string } {
    const mode = this.resolveFlatIconFitMode();
    const zoom = this.normalizeFlatIconZoom(this.gameCharacter?.flatIconZoom);
    const offsetX = this.normalizeFlatIconOffset(this.gameCharacter?.flatIconOffsetX);
    const offsetY = this.normalizeFlatIconOffset(this.gameCharacter?.flatIconOffsetY);

    const style: { [key: string]: string } = {
      'object-fit': mode === 'contain' ? 'contain' : 'cover',
      'object-position': `${offsetX}% ${offsetY}%`,
      'transform': `scale(${zoom / 100})`,
      'transform-origin': `${offsetX}% ${offsetY}%`
    };

    if ((this.gameCharacter?.flatIconFitMode || 'auto') === 'auto') {
      if (mode === 'top') {
        style['object-position'] = '50% 18%';
        style['transform'] = `scale(${Math.min(zoom, 96) / 100})`;
        style['transform-origin'] = '50% 18%';
      } else if (mode === 'contain') {
        style['object-position'] = '50% 50%';
        style['transform'] = 'scale(1)';
        style['transform-origin'] = '50% 50%';
      }
    }
    return style;
  }

  onFlatIconImageLoad(event: Event) {
    const img = event.target as HTMLImageElement;
    if (!img) return;
    this.flatIconNaturalWidth = img.naturalWidth || img.width || 0;
    this.flatIconNaturalHeight = img.naturalHeight || img.height || 0;
    this.changeDetector.markForCheck();
  }

  private resolveFlatIconFitMode(): 'center' | 'top' | 'contain' {
    const mode = this.gameCharacter?.flatIconFitMode || 'auto';
    if (mode === 'contain') return 'contain';
    if (mode === 'top') return 'top';
    if (mode === 'center') return 'center';

    const w = this.flatIconNaturalWidth;
    const h = this.flatIconNaturalHeight;
    if (w > 0 && h > 0) {
      if (h / w >= 1.25) return 'top';
      if (w / h >= 1.45) return 'contain';
    }
    return 'center';
  }

  private normalizeFlatIconZoom(value: number): number {
    const num = Number(value);
    if (!Number.isFinite(num)) return 100;
    return Math.max(50, Math.min(180, num));
  }

  private normalizeFlatIconOffset(value: number): number {
    const num = Number(value);
    if (!Number.isFinite(num)) return 50;
    return Math.max(0, Math.min(100, num));
  }

  get elevation(): number {
    return +((this.gameCharacter.posZ + (this.altitude * this.gridSize)) / this.gridSize).toFixed(1);
  }

  get chatBubbleAltitude(): number {
    /*
    let cos =  Math.cos(this.roll * Math.PI / 180);
    let sin = Math.abs(Math.sin(this.roll * Math.PI / 180));
    if (cos < 0.5) cos = 0.5;
    if (sin < 0.5) sin = 0.5;
    const altitude1 = (this.characterImageHeight + (this.name != '' ? 24 : 0)) * cos + 4;
    const altitude2 = (this.characterImageWidth / 2) * sin + 4 + this.characterImageWidth / 2;
    let ret = altitude1 > altitude2 ? altitude1 : altitude2;
    this.gameCharacter.chatBubbleAltitude = ret;
*/
    let ret = 0;
    return ret;
  }

  constructor(
    private ngZone: NgZone,
    private contextMenuService: ContextMenuService,
    private modalService: ModalService,
    private elementRef: ElementRef<HTMLElement>,
    private panelService: PanelService,
    private changeDetector: ChangeDetectorRef,
    private pointerDeviceService: PointerDeviceService,
    public gmModeService: GmModeService,
    private tabletopService: TabletopService,
    private tabletopUndoService: TabletopUndoService,
    private tabletopSelectionService: TabletopSelectionService,
    private initiativeService: InitiativeService,
    private chatMessageService: ChatMessageService,
    private dictionaryService: DictionaryService,
  ) { }

  @HostListener('dragover', ['$event'])
  onDictPaletteDragOver(e: DragEvent) {
    if (e.dataTransfer && Array.from(e.dataTransfer.types).includes('text/lycoris-dict-palette')) {
      e.preventDefault();
      e.dataTransfer.dropEffect = 'copy';
    }
  }

  @HostListener('drop', ['$event'])
  onDictPaletteDrop(e: DragEvent) {
    const types = e.dataTransfer ? Array.from(e.dataTransfer.types) : [];
    if (!types.includes('text/lycoris-dict-palette')) return;
    e.preventDefault();
    e.stopPropagation();
    const id = e.dataTransfer?.getData('text/lycoris-dict-palette');
    const entry = id ? this.dictionaryService.getPalette(id) : null;
    if (!entry || !this.gameCharacter) return;
    // ドロップでの適用は「追記」。置換は辞書パネルのボタンで行う
    this.dictionaryService.applyPaletteToCharacter(entry, this.gameCharacter, 'append');
    SoundEffect.play(PresetSound.sweep);
    this.changeDetector.markForCheck();
  }

  ngOnChanges() {
    this.movableOption = {
      tabletopObject: this.gameCharacter,
      transformCssOffset: 'translateZ(1.0px)',
      colideLayers: ['terrain'],
      isFlatMode: this.isFlatMode
    };
    this.rotableOption = {
      tabletopObject: this.gameCharacter
    };
  }

  selectForVnStage(event: Event) {
    event.preventDefault();
    event.stopPropagation();
    if (!this.canUseVnStageButton) return;
    EventSystem.trigger('VN_STAGE_SELECT_CHARACTER', { characterId: this.gameCharacter.identifier });
  }

  ngOnInit() {
    try { this.foldingBuffAutoCollapse = localStorage.getItem('udonarium.buffTower.collapsed.v1') !== 'false'; } catch (_) { }
    try { this.isVnBoardButtonVisible = localStorage.getItem('udonarium.vnStage.boardButton.visible.v1') === '1'; } catch (_) { }
    try { this._showPieceTag = localStorage.getItem('udonarium.nameLabel.pieceTag.v1') !== '0'; } catch (_) { }
    try { this._hideFlatCircle = localStorage.getItem('udonarium.flatCircle.hidden.v1') === '1'; } catch (_) { }
    try { this._showTopDownNameLabel = localStorage.getItem('udonarium.nameLabel.topdown.v1') !== '0'; } catch (_) { }
    try { this._showDirectionMarker = localStorage.getItem('udonarium.character.directionMarker.visible.v1') === '1'; } catch (_) { }
    if (this.foldingBuffAutoCollapse) this.foldingBuff = true;

    EventSystem.register(this)
      .on('UPDATE_GAME_OBJECT', event => {
        let object = ObjectStore.instance.get(event.data.identifier);
        if (!this.gameCharacter || !object) return;
        if (this.gameCharacter === object || (object instanceof ObjectNode && this.gameCharacter.contains(object))) {
          this.changeDetector.markForCheck();
        }
        // GameTableの戦闘状態変更時も再描画（イニシアチブ同期用）
        if (object instanceof GameTable) {
          this.changeDetector.markForCheck();
        }
      })
      .on('IMAGE_FILE_CHANGED', () => this.changeDetector.markForCheck())
      .on('SYNCHRONIZE_FILE_LIST', event => {
        this.changeDetector.markForCheck();
      })
      .on('UPDATE_FILE_RESOURE', event => {
        this.changeDetector.markForCheck();
      })
      .on<object>('TABLE_VIEW_ROTATE', -1000, event => {
        this.ngZone.run(() => {
          this.viewRotateX = event.data['x'];
          this.viewRotateY = event.data['y'];
          this.viewRotateZ = event.data['z'];
          this.changeDetector.markForCheck();
        });
      })
      .on('GM_MODE_CHANGED', event => {
        this.changeDetector.markForCheck();
      })
      .on('BUFF_TOWER_COLLAPSE_CHANGED', event => {
        this.ngZone.run(() => {
          this.foldingBuffAutoCollapse = !!event.data?.collapsed;
          if (this.foldingBuffAutoCollapse) this.foldingBuff = true;
          this.changeDetector.markForCheck();
        });
      })
      .on('VN_STAGE_BOARD_BUTTON_VISIBILITY_CHANGED', event => {
        this.ngZone.run(() => {
          this.isVnBoardButtonVisible = !!event.data?.visible;
          this.changeDetector.markForCheck();
        });
      })
      .on('NAME_LABEL_VISIBILITY_CHANGED', event => {
        this.ngZone.run(() => {
          if (event.data?.pieceTag !== undefined) this._showPieceTag = !!event.data.pieceTag;
          if (event.data?.topdown !== undefined) this._showTopDownNameLabel = !!event.data.topdown;
          this.changeDetector.markForCheck();
        });
      })
      .on('FLAT_CIRCLE_VISIBILITY_CHANGED', event => {
        this.ngZone.run(() => {
          this._hideFlatCircle = !!event.data?.hidden;
          this.changeDetector.markForCheck();
        });
      })
      .on('CHARACTER_DIRECTION_MARKER_VISIBILITY_CHANGED', event => {
        this.ngZone.run(() => {
          this._showDirectionMarker = !!event.data?.visible;
          this.changeDetector.markForCheck();
        });
      })
      .on('CHK_TARGET_CHANGE', -1000, event => {
        let objct = ObjectStore.instance.get(event.data.identifier);
        if (objct == this.gameCharacter) {
          this.changeDetector.detectChanges();
        }
      })
      .on('COMBAT_STATE_CHANGED', event => {
        this.changeDetector.markForCheck();
      })
      .on('CHARACTER_ANIMATION', event => {
        if (!this.gameCharacter || this.gameCharacter.identifier !== event.data.characterIdentifier) return;
        const anim = event.data.animation;
        if (!anim) return;
        this.playCharacterAnimation(anim);
      })

      .on('HIGHTLIGHT_TABLETOP_OBJECT', event => {
        if (this.gameCharacter.identifier !== event.data.identifier) { return; }
        if (this.gameCharacter.location.name != "table") { return; }

        Logger.debug(`recv focus event to ${this.gameCharacter.name}`);
        // アニメーション開始のタイマーが既にあってアニメーション開始前（ごくわずかな間）ならば何もしない
        if (this.highlightTimer != null) { return; }

        // アニメーション中であればアニメーションを初期化
        if (this.rootElementRef.nativeElement.classList.contains('focused')) {
          clearTimeout(this.unhighlightTimer);
          this.rootElementRef.nativeElement.classList.remove('focused');
        }

        // アニメーション開始処理タイマー
        this.highlightTimer = setTimeout(() => {
          this.highlightTimer = null;
          this.rootElementRef.nativeElement.classList.add('focused');
        }, 0);

        // アニメーション終了処理タイマー
        this.unhighlightTimer = setTimeout(() => {
          this.unhighlightTimer = null;
          this.rootElementRef.nativeElement.classList.remove('focused');
        }, 1010);
      });
    this.movableOption = {
      tabletopObject: this.gameCharacter,
      transformCssOffset: 'translateZ(1.0px)',
      colideLayers: ['terrain'],
      isFlatMode: this.isFlatMode
    };
    this.rotableOption = {
      tabletopObject: this.gameCharacter
    };
  }

  private playCharacterAnimation(animation: string) {
    if (!this.rootElementRef?.nativeElement) return;
    const root = this.rootElementRef.nativeElement;
    const contentEl = root.querySelector('.component-content') as HTMLElement;
    if (!contentEl) return;
    const className = `char-anim-${animation}`;
    contentEl.classList.remove('char-anim-shake', 'char-anim-jump', 'char-anim-spin', 'char-anim-lunge', 'char-anim-flash');
    void contentEl.offsetWidth; // reflow
    contentEl.classList.add(className);
    if (this.animationTimer) clearTimeout(this.animationTimer);
    this.animationTimer = setTimeout(() => {
      contentEl.classList.remove(className);
      this.animationTimer = null;
    }, 800);
  }

  ngAfterViewInit() {
    this.ngZone.runOutsideAngular(() => {
      this.input = new InputHandler(this.elementRef.nativeElement);
    });
    this.input.onStart = this.onInputStart.bind(this);
  }


  ngOnDestroy() {
    this.stopDirectionMarkerRotate();
    this.input.destroy();
    EventSystem.unregister(this);
  }

  @HostListener('dragstart', ['$event'])
  onDragstart(e: any) {
    Logger.debug('Dragstart Cancel !!!!');
    e.stopPropagation();
    e.preventDefault();
  }


  onInputStart(e: any) {
    this.input.cancel();

    // TODO:もっと良い方法考える
    if (this.isLock) {
      EventSystem.trigger('DRAG_LOCKED_OBJECT', {});
    }
  }

  get memo(): string { return this.gameCharacter ? (this.gameCharacter.memo || '') : ''; }

  editMemo() {
    const character = this.gameCharacter;
    this.modalService.open(MemoEditComponent, { title: `${character.name} のメモ`, width: 420, memo: character.memo })
      .then(value => {
        if (value == null) return;
        character.memo = String(value);
        character.update();
      });
  }

  /** 右クリック「辞書に登録」: 登録先コマ辞書を選んで登録する（行き先が分かるように） */
  async openDictRegister() {
    const dicts = this.dictionaryService.collectionsOfType('characters');
    if (!dicts.length) return;
    await this.modalService.open(DictPickerComponent, { title: '辞書に登録', width: 420, character: this.gameCharacter });
  }

  @HostListener('contextmenu', ['$event'])
  onContextMenu(e: Event) {
    e.stopPropagation();
    e.preventDefault();

    if (!this.pointerDeviceService.isAllowedToOpenContextMenu) return;

    let position = this.pointerDeviceService.pointers[0];
    const selectedCharacters = this.getSelectedCharactersForBatch();
    if (selectedCharacters.length >= 2) {
      this.openBatchContextMenu(position, selectedCharacters);
      return;
    }

    this.contextMenuService.open(position, [
      { name: 'メモを編集', action: () => this.editMemo() },
      { name: '辞書に登録', action: () => this.openDictRegister() },
      ContextMenuSeparator,
      ...(this.isAdvancedRoom ? [
        (this.isMyPiece
          ? { name: '☑ 自分のコマ', action: () => this.toggleMyPiece(false) }
          : { name: '☐ 自分のコマにする', action: () => this.toggleMyPiece(true) }),
        ContextMenuSeparator
      ] : []),
      (this.isSimpleViewForcedFull
        ? {
          name: '簡略表示に戻す', action: () => {
            this.setSimpleViewForcedFull(false);
          }
        } : {
          name: '簡易モードでもこのコマは通常表示', action: () => {
            this.setSimpleViewForcedFull(true);
          }
        }),
      ContextMenuSeparator,
      // The two switches of the sheet's display tab, right where the piece is.
      (this.hideInventory
        ? { name: '☑ テーブルインベントリ非表示', action: () => { this.hideInventory = false; } }
        : { name: '☐ テーブルインベントリ非表示', action: () => { this.hideInventory = true; } }),
      (this.nonTalkFlag
        ? { name: '☑ 発言をしない', action: () => { this.nonTalkFlag = false; } }
        : { name: '☐ 発言をしない', action: () => { this.nonTalkFlag = true; } }),
      ContextMenuSeparator,
      { 
        name: '高度・サイズ設定', action: null, subActions: [
          {
            name: '高度を0にする', action: () => {
              if (this.altitude != 0) {
                this.altitude = 0;
                SoundEffect.play(PresetSound.sweep);
              }
            },
            altitudeHande: this.gameCharacter
          },
          {
            name: 'サイズ調整',
            action: null,
            sizeHande: this.gameCharacter
          },
          (this.isAltitudeIndicate
            ? {
              name: '☑ 高度の表示', action: () => {
                this.isAltitudeIndicate = false;
                SoundEffect.play(PresetSound.sweep);
                EventSystem.trigger('UPDATE_INVENTORY', null);
              }
            } : {
              name: '☐ 高度の表示', action: () => {
                this.isAltitudeIndicate = true;
                SoundEffect.play(PresetSound.sweep);
                EventSystem.trigger('UPDATE_INVENTORY', null);
              }
            }),
          (this.isDropShadow
            ? {
              name: '☑ 影の表示', action: () => {
                this.isDropShadow = false;
                SoundEffect.play(PresetSound.sweep);
                EventSystem.trigger('UPDATE_INVENTORY', null);
              }
            } : {
              name: '☐ 影の表示', action: () => {
                this.isDropShadow = true;
                SoundEffect.play(PresetSound.sweep);
                EventSystem.trigger('UPDATE_INVENTORY', null);
              },
            })
        ]
      },
      ContextMenuSeparator,
      { name: this.isSecretDetailsHidden ? '詳細は秘匿中' : '詳細を表示', action: () => { if (!this.isSecretDetailsHidden) this.showDetail(this.gameCharacter); } },
      { name: this.isSecretDetailsHidden ? 'チャットパレットは秘匿中' : 'チャットパレットを表示', action: () => { if (!this.isSecretDetailsHidden) this.showChatPalette(this.gameCharacter) } },
      { name: this.isSecretDetailsHidden ? 'リモコンは秘匿中' : 'リモコンを表示', action: () => { if (!this.isSecretDetailsHidden) this.showRemoteController(this.gameCharacter) } },
      { name: this.isSecretDetailsHidden ? 'バフ編集は秘匿中' : 'バフ編集', action: () => { if (!this.isSecretDetailsHidden) this.showBuffEdit(this.gameCharacter) } },
      ContextMenuSeparator,
      {
        name: '共有イベントリに移動', action: () => {
          this.tabletopUndoService.moveToLocation(this.gameCharacter, 'common');
          SoundEffect.play(PresetSound.piecePut);
        }
      },
      {
        name: '個人イベントリに移動', action: () => {
          this.tabletopUndoService.moveToLocation(this.gameCharacter, Network.peerId);
          SoundEffect.play(PresetSound.piecePut);
        }
      },
      {
        name: '墓場に移動', action: () => {
          this.tabletopUndoService.moveToLocation(this.gameCharacter, 'graveyard');
          SoundEffect.play(PresetSound.sweep);
        }
      },
      /*
      {
        name: '削除', action: () => {
          Logger.debug("円柱_削除実行_キャラコマ");
          this.gameCharacter.setLocation('graveyard');
          this.deleteGameObject(this.gameCharacter);
          ObjectStore.instance.clearDeleteHistory();
        }
      },
*/
      ContextMenuSeparator,
      (this.isGmOnly
        ? {
          name: '☑ GMだけに見せる', action: () => {
            this.visibility = 'public';
            this.gameCharacter.update();
            SoundEffect.play(PresetSound.sweep);
          }
        } : {
          name: '☐ GMだけに見せる', action: () => {
            this.visibility = 'gmOnly';
            this.gameCharacter.update();
            SoundEffect.play(PresetSound.sweep);
          }
        }),
      (this.isSecretDetails
        ? {
          name: '☑ PLに詳細を隠す', action: () => {
            this.isSecretDetails = false;
            this.gameCharacter.update();
            SoundEffect.play(PresetSound.sweep);
          }
        } : {
          name: '☐ PLに詳細を隠す', action: () => {
            this.isSecretDetails = true;
            this.gameCharacter.update();
            SoundEffect.play(PresetSound.sweep);
          }
        }),
      ContextMenuSeparator,
      (this.isLock
        ? {
          name: '固定解除', action: () => {
            this.isLock = false;
            SoundEffect.play(PresetSound.unlock);
          }
        } : {
          name: '固定する', action: () => {
            this.isLock = true;
            SoundEffect.play(PresetSound.lock);
          }
        }),
      ContextMenuSeparator,
      {
        name: 'コピーを作る', action: null, subActions: [
          {
            name: '1体コピー', action: () => {
              this.cloneCharacters(1);
            }
          },
          {
            name: '数を指定してコピー', action: () => {
              const input = window.prompt('コピーする数を入力してください（1〜100）', '10');
              if (input == null) return;
              const count = Math.max(1, Math.min(100, Math.floor(Number(input))));
              if (!Number.isFinite(count)) return;
              this.cloneCharacters(count);
            }
          }
        ]
      },
      ...(this.isAdvancedRoom ? [
        ContextMenuSeparator,
        {
          name: '🎲 イニシアチブ', action: null, subActions: [
            { name: '📋 登録式でロール', action: () => this.rollInitiativeByFormula() },
            { name: '✏️ 手入力でロール...', action: () => this.openInitiativeDiceRoller([this.gameCharacter]) },
          ]
        },
        ContextMenuSeparator,
        {
          name: '⚔️ 一括判定ダメージ', action: () => this.openBatchDamagePanel()
        },
      ] : []),
    ], this.name);
  }

  private cloneCharacters(count: number) {
    const columns = Math.ceil(Math.sqrt(count));
    const cloneObjects: GameCharacter[] = [];
    for (let i = 0; i < count; i++) {
      const cloneObject = this.gameCharacter.clone();
      const col = i % columns;
      const row = Math.floor(i / columns);
      cloneObject.location.x += this.gridSize * (col + 1);
      cloneObject.location.y += this.gridSize * (row + 1);
      cloneObject.update();
      cloneObjects.push(cloneObject);
    }
    this.tabletopUndoService.recordCreate(cloneObjects);
    SoundEffect.play(PresetSound.piecePut);
  }

  private toggleMyPiece(owned: boolean) {
    this.gameCharacter.ownerPeerIds = this.setOwnerId(this.gameCharacter.ownerPeerIds, Network.peerId, owned);
    this.gameCharacter.ownerUserIds = this.setOwnerId(this.gameCharacter.ownerUserIds, Network.peerContext?.userId, owned);
    if (owned && !this.gameCharacter.sightEnabled) this.gameCharacter.sightEnabled = true;
    this.gameCharacter.update();
    SoundEffect.play(PresetSound.sweep);
  }

  private hasOwnerId(raw: string, id: string): boolean {
    return !!id && this.parseOwnerIds(raw).includes(id);
  }

  private setOwnerId(raw: string, id: string, owned: boolean): string {
    const ids = this.parseOwnerIds(raw);
    if (id) {
      const index = ids.indexOf(id);
      if (owned && index < 0) ids.push(id);
      if (!owned && 0 <= index) ids.splice(index, 1);
    }
    return JSON.stringify(ids);
  }

  private parseOwnerIds(raw: string): string[] {
    try {
      const ids = JSON.parse(raw || '[]');
      return Array.isArray(ids) ? ids.map(id => String(id)).filter(id => 0 < id.length) : [];
    } catch (e) {
      return [];
    }
  }

  private getSelectedCharactersForBatch(): GameCharacter[] {
    if (!this.gameCharacter || !this.tabletopSelectionService.isSelected(this.gameCharacter.identifier)) return [];
    if (this.tabletopSelectionService.selectedCharacterIds.size < 2) return [];

    const locationName = this.gameCharacter.location?.name;
    const characters: GameCharacter[] = [];
    for (const identifier of this.tabletopSelectionService.selectedCharacterIds) {
      const object = ObjectStore.instance.get<GameCharacter>(identifier);
      if (!(object instanceof GameCharacter)) continue;
      if (object.location?.name !== locationName) continue;
      characters.push(object);
    }
    characters.sort((a, b) => a.identifier === this.gameCharacter.identifier ? -1 : b.identifier === this.gameCharacter.identifier ? 1 : 0);
    return characters;
  }

  private openBatchContextMenu(position: any, characters: GameCharacter[]) {
    const allGmOnly = characters.every(character => (character.visibility || 'public') === 'gmOnly');
    const allSecretDetails = characters.every(character => !!character.secretDetails);
    const allLocked = characters.every(character => !!character.isLock);
    const allAltitudeIndicate = characters.every(character => !!character.isAltitudeIndicate);
    const allDropShadow = characters.every(character => !!character.isDropShadow);
    const allHideInventory = characters.every(character => !!character.hideInventory);
    const allNonTalk = characters.every(character => !!character.nonTalkFlag);
    const altitudeHandle = this.createBatchAltitudeHandle(characters);
    const sizeHandle = this.createBatchSizeHandle(characters);

    const actions: ContextMenuAction[] = [
      {
        name: '高度・サイズ設定', action: null, subActions: [
          {
            name: '高度を0にする', action: () => {
              for (const character of characters) character.altitude = 0;
              this.updateBatchCharacters(characters, PresetSound.sweep);
            },
            altitudeHande: altitudeHandle as any
          },
          {
            name: 'サイズ調整',
            action: null,
            sizeHande: sizeHandle as any
          },
          (allAltitudeIndicate
            ? {
              name: '☑ 高度の表示', action: () => {
                for (const character of characters) character.isAltitudeIndicate = false;
                this.updateBatchCharacters(characters, PresetSound.sweep);
              }
            } : {
              name: '☐ 高度の表示', action: () => {
                for (const character of characters) character.isAltitudeIndicate = true;
                this.updateBatchCharacters(characters, PresetSound.sweep);
              }
            }),
          (allDropShadow
            ? {
              name: '☑ 影の表示', action: () => {
                for (const character of characters) character.isDropShadow = false;
                this.updateBatchCharacters(characters, PresetSound.sweep);
              }
            } : {
              name: '☐ 影の表示', action: () => {
                for (const character of characters) character.isDropShadow = true;
                this.updateBatchCharacters(characters, PresetSound.sweep);
              }
            })
        ]
      },
      ContextMenuSeparator,
      {
        name: '共有インベントリに移動', action: () => this.moveBatchToLocation(characters, 'common', PresetSound.piecePut)
      },
      {
        name: '個人インベントリに移動', action: () => this.moveBatchToLocation(characters, Network.peerId, PresetSound.piecePut)
      },
      {
        name: '墓場に移動', action: () => this.moveBatchToLocation(characters, 'graveyard', PresetSound.sweep)
      },
      ContextMenuSeparator,
      (allGmOnly
        ? {
          name: '☑ GMだけに見せる', action: () => {
            for (const character of characters) character.visibility = 'public';
            this.updateBatchCharacters(characters, PresetSound.sweep);
          }
        } : {
          name: '☐ GMだけに見せる', action: () => {
            for (const character of characters) character.visibility = 'gmOnly';
            this.updateBatchCharacters(characters, PresetSound.sweep);
          }
        }),
      (allSecretDetails
        ? {
          name: '☑ PL詳細を隠す', action: () => {
            for (const character of characters) character.secretDetails = false;
            this.updateBatchCharacters(characters, PresetSound.sweep);
          }
        } : {
          name: '☐ PL詳細を隠す', action: () => {
            for (const character of characters) character.secretDetails = true;
            this.updateBatchCharacters(characters, PresetSound.sweep);
          }
        }),
      // The two switches of the sheet's display tab, for every selected piece at once. All on reads as on;
      // anything else reads as off, and one press turns them all the other way, as with the other switches here.
      (allHideInventory
        ? {
          name: '☑ テーブルインベントリ非表示', action: () => {
            for (const character of characters) character.hideInventory = false;
            this.updateBatchCharacters(characters, PresetSound.sweep);
          }
        } : {
          name: '☐ テーブルインベントリ非表示', action: () => {
            for (const character of characters) character.hideInventory = true;
            this.updateBatchCharacters(characters, PresetSound.sweep);
          }
        }),
      (allNonTalk
        ? {
          name: '☑ 発言をしない', action: () => {
            for (const character of characters) character.nonTalkFlag = false;
            this.updateBatchCharacters(characters, PresetSound.sweep);
          }
        } : {
          name: '☐ 発言をしない', action: () => {
            for (const character of characters) character.nonTalkFlag = true;
            this.updateBatchCharacters(characters, PresetSound.sweep);
          }
        }),
      ContextMenuSeparator,
      (allLocked
        ? {
          name: '固定解除', action: () => {
            for (const character of characters) character.isLock = false;
            this.updateBatchCharacters(characters, PresetSound.unlock);
          }
        } : {
          name: '固定する', action: () => {
            for (const character of characters) character.isLock = true;
            this.updateBatchCharacters(characters, PresetSound.lock);
          }
        }),
      ContextMenuSeparator,
      {
        name: 'コピーを作る', action: () => this.cloneBatchCharacters(characters)
      },
      ContextMenuSeparator,
      ...(this.isAdvancedRoom ? [
        {
          name: '🎲 イニシアチブロール', action: null, subActions: [
            { name: '📋 登録式でロール', action: () => this.rollInitiativeBatchByFormula(characters) },
            { name: '✏️ 手入力でロール...', action: () => this.openInitiativeDiceRoller(characters) },
          ]
        },
        ContextMenuSeparator,
        {
          name: '🎲 ダイス一括ロール', action: () => this.openBatchDiceRoller(characters)
        },
      ] : []),
    ];

    this.contextMenuService.open(position, actions, `${characters.length}体選択中`);
  }

  private createBatchAltitudeHandle(characters: GameCharacter[]): { altitude: number } {
    let altitude = characters[0]?.altitude || 0;
    return Object.defineProperty({}, 'altitude', {
      get: () => altitude,
      set: (value: number) => {
        altitude = Number(value);
        for (const character of characters) {
          character.altitude = altitude;
          character.update();
        }
        EventSystem.trigger('UPDATE_INVENTORY', null);
      },
      enumerable: true,
      configurable: true
    }) as { altitude: number };
  }

  private createBatchSizeHandle(characters: GameCharacter[]): { size: number } {
    let size = characters[0]?.size || 1;
    return Object.defineProperty({}, 'size', {
      get: () => size,
      set: (value: number) => {
        size = Number(value);
        for (const character of characters) {
          character.size = size;
          character.update();
        }
        EventSystem.trigger('UPDATE_INVENTORY', null);
      },
      enumerable: true,
      configurable: true
    }) as { size: number };
  }

  private moveBatchToLocation(characters: GameCharacter[], location: string, sound: string) {
    this.tabletopUndoService.beginMoveGroup(characters);
    for (const character of characters) character.setLocation(location);
    this.tabletopUndoService.endMoveGroup(characters);
    this.tabletopSelectionService.clear();
    SoundEffect.play(sound);
    EventSystem.trigger('UPDATE_INVENTORY', null);
    this.changeDetector.markForCheck();
  }

  private updateBatchCharacters(characters: GameCharacter[], sound: string) {
    for (const character of characters) character.update();
    SoundEffect.play(sound);
    EventSystem.trigger('UPDATE_INVENTORY', null);
    this.changeDetector.markForCheck();
  }

  private async rollInitiativeBatch(characters: GameCharacter[], diceSize: number) {
    const visibleResults: string[] = [];
    const gmResults: string[] = [];
    for (const character of characters) {
      const formulaResult = await this.initiativeService.rollInitiativeFormulaAsync(character);
      let roll: number;
      let detail: string;
      if (formulaResult) {
        roll = formulaResult.value;
        detail = formulaResult.detail;
      } else {
        roll = Math.floor(Math.random() * diceSize) + 1;
        detail = `1d${diceSize}`;
      }
      character.initiative = roll;
      const isGmOnly = (character.visibility || 'public') === 'gmOnly';
      const line = `${character.name}: ${roll} (${detail})`;
      if (isGmOnly) {
        gmResults.push(line);
      } else {
        visibleResults.push(line);
      }
    }
    this.updateBatchCharacters(characters, PresetSound.diceRoll1);
    EventSystem.trigger('COMBAT_STATE_CHANGED', {});

    // チャットログに送信
    const diceNotation = `1d${diceSize}`;
    if (visibleResults.length > 0) {
      this.sendInitiativeChat(`🎲 イニシアチブロール（${diceNotation}）`, visibleResults, false);
    }
    if (gmResults.length > 0) {
      this.sendInitiativeChat(`🎲 イニシアチブロール（${diceNotation}）【GM限定】`, gmResults, true);
    }
  }

  private promptInitiativeBatch(characters: GameCharacter[]) {
    const input = prompt(`${characters.length}体のキャラクターのイニシアチブを設定\nカンマ区切りで入力してください\n例: 15,12,8,3`);
    if (!input) return;
    const values = input.split(',').map(v => parseInt(v.trim())).filter(v => !isNaN(v));
    if (values.length === 0) return;
    const visibleResults: string[] = [];
    const gmResults: string[] = [];
    for (let i = 0; i < characters.length && i < values.length; i++) {
      characters[i].initiative = values[i];
      const isGmOnly = (characters[i].visibility || 'public') === 'gmOnly';
      const line = `${characters[i].name}: ${values[i]}`;
      if (isGmOnly) {
        gmResults.push(line);
      } else {
        visibleResults.push(line);
      }
    }
    this.updateBatchCharacters(characters, PresetSound.sweep);
    EventSystem.trigger('COMBAT_STATE_CHANGED', {});

    if (visibleResults.length > 0) {
      this.sendInitiativeChat('✏️ イニシアチブ設定', visibleResults, false);
    }
    if (gmResults.length > 0) {
      this.sendInitiativeChat('✏️ イニシアチブ設定【GM限定】', gmResults, true);
    }
  }

  private openInitiativeDiceRoller(characters: GameCharacter[]) {
    const option: PanelOption = { width: 400, height: 220, left: 200, top: 200, title: 'イニシアチブロール' };
    const component = this.panelService.open<InitiativeDiceRollerComponent>(InitiativeDiceRollerComponent, option);
    if (component) {
      component.characters = characters;
    }
  }

  private sendInitiativeChat(title: string, lines: string[], secret: boolean) {
    const text = `${title}\n${lines.join(' / ')}`;
    const chatTabList = ObjectStore.instance.get<ChatTabList>('ChatTabList');
    const sysTab = chatTabList ? chatTabList.systemMessageTab : null;
    this.chatMessageService.sendSystemMessage(sysTab, text, '#4B0082', secret);
  }

  private openBatchDiceRoller(characters: GameCharacter[]) {
    const option: PanelOption = { width: 450, height: 500, left: 200, top: 150, title: 'ダイス一括ロール' };
    const component = this.panelService.open<BatchDiceRollerComponent>(BatchDiceRollerComponent, option);
    if (component) {
      component.characters = characters;
    }
  }

  private openBatchDamagePanel() {
    const targeted = ObjectStore.instance.getObjects<GameCharacter>(GameCharacter)
      .filter(c => c.targeted && c.location.name === this.gameCharacter.location.name);
    if (targeted.length === 0) {
      alert('ターゲット指定されたコマがいません。\nコマを右クリック → 対象指定 してください。');
      return;
    }
    const option: PanelOption = { width: 480, height: 600, left: 200, top: 100, title: '⚔️ 一括判定ダメージ' };
    const component = this.panelService.open<BatchDamagePanelComponent>(BatchDamagePanelComponent, option);
    if (component) {
      component.attacker = this.gameCharacter;
    }
  }

  private async rollInitiativeSingle(diceSize: number) {
    const char = this.gameCharacter;
    const formulaResult = await this.initiativeService.rollInitiativeFormulaAsync(char);
    let roll: number;
    let detail: string;
    if (formulaResult) {
      roll = formulaResult.value;
      detail = formulaResult.detail;
    } else {
      roll = Math.floor(Math.random() * diceSize) + 1;
      detail = `1d${diceSize}`;
    }
    char.initiative = roll;
    char.update();
    SoundEffect.play(PresetSound.diceRoll1);
    this.initiativeService.resortCombatByInitiative();

    const isGmOnly = (char.visibility || 'public') === 'gmOnly';
    const line = `${char.name}: ${roll} (${detail})`;
    const title = `🎲 イニシアチブロール`;
    this.sendInitiativeChat(isGmOnly ? `${title}【GM限定】` : title, [line], isGmOnly);
  }

  private async rollInitiativeByFormula() {
    const char = this.gameCharacter;
    const formulaResult = await this.initiativeService.rollInitiativeFormulaAsync(char);
    if (!formulaResult) {
      const input = prompt(`${char.name}のイニシアチブ計算式が登録されていません。\n共通データの「initiativeFormula」に式を入力してください。\n例: 1d20+{敏捷度}`);
      return;
    }
    char.initiative = formulaResult.value;
    char.update();
    SoundEffect.play(PresetSound.diceRoll1);
    this.initiativeService.resortCombatByInitiative();

    const isGmOnly = (char.visibility || 'public') === 'gmOnly';
    const line = `${char.name}: ${formulaResult.value} (${formulaResult.detail})`;
    const title = `🎲 イニシアチブロール（登録式）`;
    this.sendInitiativeChat(isGmOnly ? `${title}【GM限定】` : title, [line], isGmOnly);
  }

  private async rollInitiativeBatchByFormula(characters: GameCharacter[]) {
    const visibleResults: string[] = [];
    const gmResults: string[] = [];
    let hasNoFormula = false;
    for (const character of characters) {
      const formulaResult = await this.initiativeService.rollInitiativeFormulaAsync(character);
      if (!formulaResult) {
        hasNoFormula = true;
        continue;
      }
      character.initiative = formulaResult.value;
      const isGmOnly = (character.visibility || 'public') === 'gmOnly';
      const line = `${character.name}: ${formulaResult.value} (${formulaResult.detail})`;
      if (isGmOnly) {
        gmResults.push(line);
      } else {
        visibleResults.push(line);
      }
    }
    this.updateBatchCharacters(characters, PresetSound.diceRoll1);
    this.initiativeService.resortCombatByInitiative();

    if (visibleResults.length > 0) {
      this.sendInitiativeChat('🎲 イニシアチブロール（登録式）', visibleResults, false);
    }
    if (gmResults.length > 0) {
      this.sendInitiativeChat('🎲 イニシアチブロール（登録式）【GM限定】', gmResults, true);
    }
    if (hasNoFormula) {
      alert('計算式が未登録のコマがあります。\n共通データの「initiativeFormula」に式を入力してください。');
    }
  }

  private promptInitiativeSingle() {
    const char = this.gameCharacter;
    const input = prompt(`${char.name}のイニシアチブを入力`);
    if (!input) return;
    const value = parseInt(input.trim());
    if (isNaN(value)) return;
    char.initiative = value;
    char.update();
    SoundEffect.play(PresetSound.sweep);
    EventSystem.trigger('COMBAT_STATE_CHANGED', {});

    const isGmOnly = (char.visibility || 'public') === 'gmOnly';
    const line = `${char.name}: ${value}`;
    const title = '✏️ イニシアチブ設定';
    this.sendInitiativeChat(isGmOnly ? `${title}【GM限定】` : title, [line], isGmOnly);
  }

  private cloneBatchCharacters(characters: GameCharacter[]) {
    const cloneObjects: GameCharacter[] = [];
    for (const character of characters) {
      const cloneObject = character.clone();
      cloneObject.location.x += this.gridSize;
      cloneObject.location.y += this.gridSize;
      cloneObject.update();
      cloneObjects.push(cloneObject);
    }
    this.tabletopUndoService.recordCreate(cloneObjects);
    SoundEffect.play(PresetSound.piecePut);
  }

  forceFullView(event?: Event) {
    if (event) {
      event.preventDefault();
      event.stopPropagation();
    }
    this.setSimpleViewForcedFull(true);
  }

  markerRingTransform(index: number, total: number): string {
    const safeTotal = Math.max(1, total);
    const span = Math.min(220, Math.max(0, (safeTotal - 1) * 36));
    const markerStartOffset = -90;
    const angle = safeTotal === 1 ? 180 + markerStartOffset : 180 + markerStartOffset - (span / 2) + (span * index / (safeTotal - 1));
    const radius = Math.max(18, (this.size * this.gridSize / 2) + 8);
    return `translate(-50%, -50%) rotate(${angle}deg) translate(${radius}px) rotate(${-angle}deg)`;
  }

  startDirectionMarkerRotate(event: MouseEvent | TouchEvent) {
    if (!this.canRotateByDirectionMarker) return;
    if ((event as MouseEvent).button === 1 || (event as MouseEvent).button === 2) return;
    if (event.cancelable) event.preventDefault();
    event.stopPropagation();

    this.isDirectionMarkerRotating = true;
    this.directionMarkerRotated = false;
    this.onMove();
    this.updateRotateByDirectionMarkerEvent(event);

    document.addEventListener('mousemove', this.onDirectionMarkerMouseMove, { passive: false });
    document.addEventListener('mouseup', this.onDirectionMarkerMouseUp, { passive: false });
    document.addEventListener('touchmove', this.onDirectionMarkerTouchMove, { passive: false });
    document.addEventListener('touchend', this.onDirectionMarkerTouchEnd, { passive: false });
    document.addEventListener('touchcancel', this.onDirectionMarkerTouchEnd, { passive: false });
  }

  private onDirectionMarkerMouseMove = (event: MouseEvent) => this.moveDirectionMarkerRotate(event);
  private onDirectionMarkerTouchMove = (event: TouchEvent) => this.moveDirectionMarkerRotate(event);
  private onDirectionMarkerMouseUp = (event: MouseEvent) => this.endDirectionMarkerRotate(event);
  private onDirectionMarkerTouchEnd = (event: TouchEvent) => this.endDirectionMarkerRotate(event);

  private moveDirectionMarkerRotate(event: MouseEvent | TouchEvent) {
    if (!this.isDirectionMarkerRotating) return;
    if (event.cancelable) event.preventDefault();
    event.stopPropagation();
    this.updateRotateByDirectionMarkerEvent(event);
  }

  private endDirectionMarkerRotate(event?: MouseEvent | TouchEvent) {
    if (!this.isDirectionMarkerRotating) return;
    if (event) {
      if (event.cancelable) event.preventDefault();
      event.stopPropagation();
    }
    this.stopDirectionMarkerRotate();
    this.snapRotateToPolygonal();
    this.gameCharacter.update();
    if (this.directionMarkerRotated) this.onMoved();
    this.changeDetector.markForCheck();
  }

  private stopDirectionMarkerRotate() {
    this.isDirectionMarkerRotating = false;
    document.removeEventListener('mousemove', this.onDirectionMarkerMouseMove);
    document.removeEventListener('mouseup', this.onDirectionMarkerMouseUp);
    document.removeEventListener('touchmove', this.onDirectionMarkerTouchMove);
    document.removeEventListener('touchend', this.onDirectionMarkerTouchEnd);
    document.removeEventListener('touchcancel', this.onDirectionMarkerTouchEnd);
  }

  private updateRotateByDirectionMarkerEvent(event: MouseEvent | TouchEvent) {
    const point = this.getClientPoint(event);
    if (!point) return;
    const rect = this.rootElementRef?.nativeElement?.getBoundingClientRect();
    if (!rect) return;
    const centerX = rect.left + rect.width / 2;
    const centerY = rect.top + rect.height / 2;
    const angle = Math.atan2(point.y - centerY, point.x - centerX) * 180 / Math.PI;
    this.rotate = this.normalizeAngle(angle - 90);
    this.directionMarkerRotated = true;
    this.changeDetector.markForCheck();
  }

  private getClientPoint(event: MouseEvent | TouchEvent): { x: number, y: number } | null {
    if (event instanceof MouseEvent) return { x: event.clientX, y: event.clientY };
    const touch = event.touches && event.touches.length ? event.touches[0] : (event.changedTouches && event.changedTouches.length ? event.changedTouches[0] : null);
    return touch ? { x: touch.clientX, y: touch.clientY } : null;
  }

  private snapRotateToPolygonal(polygonal: number = 24) {
    if (polygonal <= 1) return;
    let rotate = this.rotate;
    rotate = rotate < 0 ? rotate - (180 / polygonal) : rotate + (180 / polygonal);
    rotate -= rotate % (360 / polygonal);
    this.rotate = this.normalizeAngle(rotate);
  }

  private normalizeAngle(degrees: number): number {
    const normalized = degrees % 360;
    return normalized < 0 ? normalized + 360 : normalized;
  }

  private setSimpleViewForcedFull(forceFull: boolean) {
    if (forceFull) {
      GameCharacterComponent.simpleViewFullIdentifiers.add(this.gameCharacter.identifier);
    } else {
      GameCharacterComponent.simpleViewFullIdentifiers.delete(this.gameCharacter.identifier);
    }
    GameCharacterComponent.saveSimpleViewFullIdentifiers();
    this.changeDetector.markForCheck();
  }

  private static loadSimpleViewFullIdentifiers(): Set<string> {
    try {
      const raw = localStorage.getItem(GameCharacterComponent.SIMPLE_VIEW_FULL_STORAGE_KEY);
      const values = raw ? JSON.parse(raw) : [];
      return new Set(Array.isArray(values) ? values.map(value => String(value)) : []);
    } catch (e) {
      return new Set();
    }
  }

  private static saveSimpleViewFullIdentifiers() {
    try {
      localStorage.setItem(GameCharacterComponent.SIMPLE_VIEW_FULL_STORAGE_KEY, JSON.stringify(Array.from(GameCharacterComponent.simpleViewFullIdentifiers)));
    } catch (e) {
      Logger.warn('simple view full identifiers save failed', e);
    }
  }

  private deleteGameObject(gameObject: GameObject) {
    gameObject.destroy();
    this.changeDetector.markForCheck();
  }

  onMove() {
    SoundEffect.play(PresetSound.piecePick);
  }

  onMoved() {
    SoundEffect.play(PresetSound.piecePut);
  }

  checkKey(event) {
    //イベント処理
    let key_event = event || window.event;
    let key_shift = (key_event.shiftKey);
    let key_ctrl = (key_event.ctrlKey);
    let key_alt = (key_event.altKey);
    let key_meta = (key_event.metaKey);
    //キーに対応した処理
    
    if (key_shift) Logger.debug("shiftキー");
    if (key_ctrl) Logger.debug("ctrlキー");
    if (key_alt) {
      Logger.debug("altキー");
      this.gameCharacter.targeted = this.gameCharacter.targeted ? false : true;
    }
    if (key_meta) Logger.debug("metaキー");

    if (key_shift && key_alt) {
      Logger.debug("shift+ALTキー");
      let objects = ObjectStore.instance.getObjects(GameCharacter);
      for (let object of objects) {
        object.targeted = false;
        EventSystem.trigger('CHK_TARGET_CHANGE', { identifier: object.identifier, className: object.aliasName });
      }
    }

    //出力
  }

  private adjustMinBounds(value: number, min: number = 0): number {
    return value < min ? min : value;
  }

  private showDetail(gameObject: GameCharacter) {
    let coordinate = this.pointerDeviceService.pointers[0];
    let title = 'キャラクターシート';
    if (gameObject.name.length) title += ' - ' + gameObject.name;
    let option: PanelOption = { title: title, left: coordinate.x - 400, top: coordinate.y - 300, width: 800, height: 600 };
    let component = this.panelService.open<GameCharacterSheetComponent>(GameCharacterSheetComponent, option);
    component.tabletopObject = gameObject;
  }

  private showChatPalette(gameObject: GameCharacter) {
    let coordinate = this.pointerDeviceService.pointers[0];
    let option: PanelOption = { left: coordinate.x - 250, top: Math.max(0, Math.min(coordinate.y - 280, window.innerHeight - 580)), width: 615, height: Math.min(560, Math.max(350, window.innerHeight - 60)) };
    let component = this.panelService.open<ChatPaletteComponent>(ChatPaletteComponent, option);
    component.character = gameObject;
  }

  private showRemoteController(gameObject: GameCharacter) {
    let coordinate = this.pointerDeviceService.pointers[0];
    let option: PanelOption = { left: coordinate.x - 250, top: coordinate.y - 175, width: 700, height: 600 };
    let component = this.panelService.open<RemoteControllerComponent>(RemoteControllerComponent, option);
    component.character = gameObject;
  }

  private showBuffEdit(gameObject: GameCharacter) {
    let coordinate = this.pointerDeviceService.pointers[0];
    let option: PanelOption = { left: coordinate.x, top: coordinate.y, width: 420, height: 300 };
    option.title = gameObject.name + 'のバフ編集';
    let component = this.panelService.open<GameCharacterBuffViewComponent>(GameCharacterBuffViewComponent, option);
    component.character = gameObject;
  }

  private foldingBuffFlag(flag: boolean){
    Logger.debug('private foldingBuffFlag');
    this.foldingBuff = flag;
  }

  get isAdvancedMode(): boolean {
    return this.tabletopService.currentTable?.roomMode === 'advanced';
  }

  get autoBuffs(): AutoBuffEntry[] {
    return this.isAdvancedMode && this.gameCharacter ? this.gameCharacter.getAutoBuffs() : [];
  }

  get hasAutoBuffs(): boolean {
    return 0 < this.autoBuffs.length;
  }

  get hasBuffTags(): boolean {
    return this.buffNum > 0 || this.hasAutoBuffs;
  }

  get buffNum(): number{
    let textBuffNum = 0;
    if (this.gameCharacter.buffDataElement && this.gameCharacter.buffDataElement.children.length > 0){
      textBuffNum = this.gameCharacter.buffDataElement.children[0].children.length;
    }
    return textBuffNum + this.autoBuffs.length;
  }

  autoBuffLabel(buff: AutoBuffEntry): string {
    const op = this.autoBuffOperationLabel(buff.operation);
    let value = '';
    if (buff.operation === 'add' || buff.operation === 'append') value = `${buff.value >= 0 ? '+' : ''}${buff.value}`;
    else if (buff.operation === 'replace') value = `=${buff.value}`;
    else if (buff.operation === 'create') value = `${buff.newElementType === '' ? '通常' : 'リソース'}=${buff.value}`;
    else if (buff.operation === 'palette') return '';
    else value = `記録`;
    return `${buff.name} ${buff.targetStat}/${op}${value}/${buff.rounds}R`;
  }

  get hasAutoBuffPalette(): boolean {
    return this.autoBuffs.some(b => b.paletteCommand);
  }

  rollAutoBuffPalette(buff: AutoBuffEntry, event: Event) {
    if (event) { event.preventDefault(); event.stopPropagation(); }
    if (!this.gameCharacter || !buff.paletteCommand) return;
    const character = this.gameCharacter;
    const palette = character.chatPalette;
    const charDice = palette ? palette.dicebot : '';
    const gameType = (charDice && charDice !== 'DiceBot') ? charDice : Config.instance.defaultDiceBot;
    const sendFrom = character.identifier;
    const tachieNum = character.selectedTachieNum || 0;
    const messageColor = character.chatColorCode && character.chatColorCode.length ? character.chatColorCode[0] : '#000000';

    let evaluated = buff.paletteCommand;
    if (palette) {
      evaluated = palette.evaluate(buff.paletteCommand, character.rootDataElement, character, true);
    }
    const chatTab = ChatTabList.instance.children[0] as any;
    if (!chatTab) return;

    DiceBot.loadGameSystemAsync(gameType).then(gameSystem => {
      this.chatMessageService.sendMessage(chatTab, evaluated, gameSystem, sendFrom, '', tachieNum, messageColor);
    });
  }

  autoBuffOperationLabel(op: AutoBuffOperation): string {
    switch (op) {
      case 'add': return '加算';
      case 'append': return '最大値追加';
      case 'current': return '現状記録';
      case 'replace': return '置換';
      case 'create': return '新規要素';
      case 'palette': return 'チャパレ';
    }
  }
}
