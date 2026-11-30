import GameSystemClass from 'bcdice/lib/game_system';
import { GameSystemInfo } from 'bcdice/lib/bcdice/game_system_list.json';

import BCDiceLoader from './bcdice/bcdice-loader';
import { ChatMessage, ChatMessageContext, ChatMessageTargetContext } from './chat-message';
import { ChatTab } from './chat-tab';
import { TableSelecter } from './table-selecter';
import { SyncObject } from './core/synchronize-object/decorator';
import { GameObject } from './core/synchronize-object/game-object';
import { GameCharacter, AutoBuffOperation, BuffExpireTiming } from './game-character';
import { GameCharacterGroup } from './game-character-group';
import { DataElement } from './data-element';

import { ObjectStore } from './core/synchronize-object/object-store';
import { EventSystem } from './core/system';
import { PromiseQueue } from './core/system/util/promise-queue';
import { Logger } from './core/system/util/logger';
import { StringUtil } from './core/system/util/string-util';
import { CutInLauncher } from './cut-in-launcher';
import { DiceTable } from './dice-table';
import { DiceTablePalette } from './chat-palette';

import { PeerCursor } from './peer-cursor';

import KariDice from './KariDice';
import IdoDice from './IdoDice';
// 追加カスタムダイスは下記追記
// import *** from './***';

interface ResourceEditOption {
  limitMinMax: boolean;
  zeroLimit: boolean;
  isErr: boolean;
}

interface ResourceEdit {
  target: string;
  operator: string;
  diceResult: string;
  command: string;
  replace: string;
  reuseText?: string;
  groups?: number[];
  expression?: string;
  isDiceRoll: boolean;
  calcAns: number;
  nowOrMax: string;
  option: ResourceEditOption;
  object: GameCharacter;
  targeted: boolean;
}

interface BuffEdit {
  command: string;
  object : GameCharacter;
  targeted : boolean;
};

interface DiceRollResult {
  id: string;
  result: string;
  isSecret: boolean;
  // BCDice構造化データ
  rands: [number, number][];
  detailedRands: { kind: string; sides: number; value: number; }[];
  isSuccess: boolean;
  isFailure: boolean;
  isCritical: boolean;
  isFumble: boolean;
}

interface ResourceByCharacter{
  resourceCommand : string;
  object : GameCharacter;
  // コロンなしのロール（コマンドの間にあった断片）。拡張ダイスボットが効いている卓で、resourceEditProcess が振る。
  plainRoll?: boolean;
}

interface BuffByCharacter{
  buffCommand : string;
  object : GameCharacter;
}

@SyncObject('dice-bot')
export class DiceBot extends GameObject {
  private static loader: BCDiceLoader;
  private static queue: PromiseQueue = DiceBot.initializeDiceBotQueue();

  static diceBotInfos: GameSystemInfo[] = [];

  static getCustomGameSystemInfo(ststem: GameSystemClass, locale: string): GameSystemInfo{
    const gameSystemInfo: GameSystemInfo = {
      id: ststem.ID,
      name: ststem.NAME,
      className: ststem.ID,
      sortKey: ststem.SORT_KEY,
      locale: locale,
      superClassName: "Base",
    };
    return gameSystemInfo;
  }

  private static listAvailableGameSystems(): GameSystemInfo[]{
    const diceBotInfos: GameSystemInfo[] = DiceBot.loader.listAvailableGameSystems();
    diceBotInfos.push( this.getCustomGameSystemInfo( KariDice as GameSystemClass, "ja_jp" ));
    diceBotInfos.push( this.getCustomGameSystemInfo( IdoDice as GameSystemClass, "ja_jp" ));
    // 追加カスタムダイスは下記追記
    // diceBotInfos.push( getCustomGameSystemInfo( *** ));
    return diceBotInfos;
  }

  static async diceRollAsync(message: string, gameSystem: GameSystemClass): Promise<DiceRollResult> {
    return DiceBot.queue.add(() => {
      try {
        const result = gameSystem.eval(message);
        if (result) {
          return {
            id: gameSystem.ID,
            result: `${gameSystem.ID} : ${result.text}`.replace(/\n?(#\d+)\n/ig, '$1 '),
            isSecret: result.secret,
            rands: result.rands || [],
            detailedRands: result.detailedRands || [],
            isSuccess: result.success || false,
            isFailure: result.failure || false,
            isCritical: result.critical || false,
            isFumble: result.fumble || false,
          };
        }
      } catch (e) {
        Logger.error(e);
      }
      return { id: gameSystem.ID, result: '', isSecret: false, rands: [], detailedRands: [], isSuccess: false, isFailure: false, isCritical: false, isFumble: false };
    });
  }

  static async getHelpMessage(gameType: string): Promise<string> {
    try {
      const gameSystem = await DiceBot.loadGameSystemAsync(gameType);
      return gameSystem.HELP_MESSAGE;
    } catch (e) {
      Logger.error(e);
    }
    return '';
  }

  static loadCustomGameSystem(gameType: string): any{
    if ( gameType == 'KariDice') { return KariDice; }
    if ( gameType == 'IdoDice') { return IdoDice; }
    // 追加カスタムダイスは下記追記
    // if( gameType == '***') return ***;

    return null;
  }

  static async loadGameSystemAsync(gameType: string): Promise<GameSystemClass> {
    return await DiceBot.queue.add(() => {
      let system = this.loadCustomGameSystem( gameType );
      if ( system ) {
        return system;
      }
      const id = this.diceBotInfos.some((info) => info.id === gameType) ? gameType : 'DiceBot';
      try {
        return DiceBot.loader.getGameSystemClass(id);
      } catch {
        return DiceBot.loader.dynamicLoad(id);
      }
    });
  }

  private static initializeDiceBotQueue(): PromiseQueue {
    let queue = new PromiseQueue('DiceBotQueue');
    queue.add(async () => {
      DiceBot.loader = new (await import(
        /* webpackChunkName: "lib/bcdice/bcdice-loader" */
        './bcdice/bcdice-loader')
      ).default();
      DiceBot.diceBotInfos = DiceBot.listAvailableGameSystems()
        .sort((a, b) => {
          if (a.sortKey < b.sortKey) return -1;
          if (a.sortKey > b.sortKey) return 1;
          return 0;
        });
    });
    return queue;
  }

  getDiceTables(): DiceTable[] {
    return ObjectStore.instance.getObjects(DiceTable);
  }

  static deleteMyselfResourceBuff(str: string): string{
    let beforeIsSpace = true;
    let beforeIsT = false;
    let tCommand = false;
    let deleteCommand = false;
    let str2 = '';
    for (let i = 0; i < str.length; i++) {
      let chktext :string = str[i];

      if ( beforeIsSpace && chktext.match(/[tTｔＴ]/)){
        beforeIsSpace = false;
        beforeIsT = true;
        deleteCommand = false;
        tCommand = false;
        Logger.debug( 'sendChat文字置換' + 'match(/[tTｔＴ]/)');
        str2 = str2 + str[i];
        continue;
      }

      if ( beforeIsT && chktext.match(/[:：&＆]/)){
        beforeIsSpace = false;
        beforeIsT = false;
        deleteCommand = false;
        tCommand = true;
        Logger.debug( 'sendChat文字置換' + 'match(/[:：&＆]/)');
        str2 = str2 + str[i];
        continue;
      }

      if ( (tCommand || beforeIsSpace || deleteCommand) && chktext.match(/[:：&＆]/)){
        beforeIsSpace = false;
        beforeIsT = false;
        deleteCommand = true;
        tCommand = false;
        continue;
      }

      if ( chktext.match(/\s/)){
        beforeIsSpace = true;
        beforeIsT = false;
        deleteCommand = false;
        tCommand = false;
        str2 = str2 + str[i];
        Logger.debug( 'sendChat文字置換' + 'match(/\\s/)');
        continue;
      }else{
        beforeIsSpace = false;
      }

      if(deleteCommand){
        continue;
      }

      str2 = str2 + str[i];
    }
    return str2;
  }

  // リソース操作コマンドでs付きがあるか判定
  checkSecretEditCommand(chatText: string): boolean {
    const text: string = ' ' + StringUtil.toHalfWidth(chatText).toLowerCase();
    const replaceText = text.replace('：', ':');
    let m = replaceText.match(/\sST?:/i);
    if( m ) return true;
    return false;
  }

  // 繰り返しコマンドを除去し、sより後ろがCOMMAND_PATTERNにマッチするか確認
  checkSecretDiceCommand(gameSystem: GameSystemClass, chatText: string): boolean {
    const text: string = StringUtil.toHalfWidth(chatText).toLowerCase();
    const nonRepeatText = text.replace(/^(\d+)?\s+/, 'repeat1 ').replace(/^x(\d+)?\s+/, 'repeat1 ').replace(/repeat(\d+)?\s+/, '');
    const regArray = /^s(.*)?/ig.exec(nonRepeatText);
    Logger.debug('checkSecretDiceCommand:' + chatText + ' gameSystem.name:' + gameSystem.name);

    if ( gameSystem.COMMAND_PATTERN ){
      return regArray && gameSystem.COMMAND_PATTERN.test(regArray[1]);
    }
    Logger.debug('checkSecretDiceCommand:' + false);
    return false;
  }

  // GameObject Lifecycle
  onStoreAdded() {
    super.onStoreAdded();
    EventSystem.register(this)
      .on('SEND_MESSAGE', async event => {
        const chatMessage = ObjectStore.instance.get<ChatMessage>(event.data.messageIdentifier);
        if (!chatMessage || !chatMessage.isSendFromSelf || chatMessage.isSystem) { return; }

        let text: string;
        if (event.data.messageTrget){
         text = StringUtil.toHalfWidth(event.data.messageTrget.text);
        }else{
         text = StringUtil.toHalfWidth(chatMessage.text);
        }
        // 拡張ダイスボットが効いている卓では、コマンド（: や &）を含む行のコロンなしのロールは resourceEditProcess が振る（$n で使い回せるように）。
        // 二度振りにならないように、ここでは振らない。
        if (this.extendedDiceBotOn() && text.split(/\s/).some(piece => /^(t?[:&][^:：&＆])+/i.test(piece))) return;

        const gameType: string = chatMessage.tags ? chatMessage.tags[0] : '';

        try {
          const regArray = /^((\d+)?\s+)?(.*)?/ig.exec(text);
          const repeat: number = (regArray[2] != null) ? Number(regArray[2]) : 1;
          let rollText: string = (regArray[3] != null) ? regArray[3] : text;
          Logger.debug('SEND_MESSAGE gameType :' + gameType);
          const gameSystem = await DiceBot.loadGameSystemAsync(gameType);
          if ( gameSystem.COMMAND_PATTERN ){
            if ( !gameSystem.COMMAND_PATTERN.test(rollText)) { return; }
          }
          if (!rollText || repeat < 1 ) { return; }

          // 繰り返しコマンドに変換
          if (repeat > 1) {
            rollText = `x${repeat} ${rollText}`;
          }

          const rollResult = await DiceBot.diceRollAsync(rollText, gameSystem);
          if (!rollResult.result) { return; }

          if (event.data.messageTrget){
            if (event.data.messageTrget.object){
              this.sendResultMessage(rollResult, chatMessage, ' [' + event.data.messageTrget.object.name +']');
            }else{
              this.sendResultMessage(rollResult, chatMessage);
            }
          }else{
            this.sendResultMessage(rollResult, chatMessage);
          }
        } catch (e) {
          Logger.error(e);
        }
        return;
      })
      .on('DICE_TABLE_MESSAGE', async event => {
        Logger.debug('ダイス表判定');

        const chatMessage = ObjectStore.instance.get<ChatMessage>(event.data.messageIdentifier);
        if (!chatMessage || !chatMessage.isSendFromSelf || chatMessage.isSystem) { return; }

        const text: string = StringUtil.toHalfWidth(chatMessage.text).trim();
        const splitText = text.split(/\s/);

        const diceTable = this.getDiceTables() ;
        if ( !diceTable ) {return; }
        if ( splitText.length == 0 ) {return; }

        Logger.debug('コマンド候補:' + splitText[0] );

        const rollDice = null ;
        let rollTable = null;
        for ( const table of diceTable){
          if ( table.command == splitText[0] ){
            rollTable = table;
          }
        }
        if ( !rollTable ) { return; }

        try {
          const regArray = /^((\d+)?\s+)?(.*)?/ig.exec(rollTable.dice);
          const repeat: number = (regArray[2] != null) ? Number(regArray[2]) : 1;
          const rollText: string = (regArray[3] != null) ? regArray[3] : text;
          const finalResult: DiceRollResult = { id: null, result: '', isSecret: false, rands: [], detailedRands: [], isSuccess: false, isFailure: false, isCritical: false, isFumble: false };
          for (let i = 0; i < repeat && i < 32; i++) {
            const gameSystem = await DiceBot.loadGameSystemAsync(rollTable.diceTablePalette.dicebot);
            const rollResult = await DiceBot.diceRollAsync(rollText, gameSystem);
            if (rollResult.result.length < 1) { break; }

            finalResult.result += rollResult.result;
            finalResult.isSecret = finalResult.isSecret || rollResult.isSecret;
            if (1 < repeat) { finalResult.result += ` #${i + 1}`; }
          }

          const rolledDiceNum = finalResult.result.match(/\d+$/);
          let tableAns = 'ダイス目の番号が表にありません';
          if ( rolledDiceNum ){
            Logger.debug('rolledDiceNum:' + rolledDiceNum[0] );

            const tablePalette = rollTable.diceTablePalette.getPalette();
            Logger.debug('tablePalette:' + tablePalette );
            for ( const i in tablePalette ){
              Logger.debug('oneTable:' + tablePalette[i] );

              const splitOneTable = tablePalette[i].split(/[:：,，\s]/);
              if ( splitOneTable[0] == rolledDiceNum[0] ){
                tableAns = tablePalette[i].replace(/\\n/g, '\n');
              }
            }

          }
          finalResult.result += '\n' + tableAns;
          this.sendResultMessage(finalResult , chatMessage);

        } catch (e) {
          Logger.error(e);
        }
        return;
      })
      .on('RESOURCE_EDIT_MESSAGE', async event => {
        const chatMessage = ObjectStore.instance.get<ChatMessage>(event.data.messageIdentifier);
        if (!chatMessage || !chatMessage.isSendFromSelf || chatMessage.isSystem) { return; }

        const text: string = StringUtil.toHalfWidth(chatMessage.text);
        const gameType: string = chatMessage.tags ? chatMessage.tags[0] : '';
        
        Logger.debug('リソース操作判定');
        this.checkResourceEditCommand( chatMessage , event.data.messageTargetContext ? event.data.messageTargetContext : []);
        return;
      })

      // ダイスからぶりによる擬似的なダイス交換を行う
      //
      // 注※
      // 空振り処理は実装しているが
      // 数学上　実行によって実行後の判定の成功率やダイスの偏りに影響は及ぼさない
      //
      // コードを実装した円柱は、採用しているユドナリウムLycorisのダイスの乱数発生器にχ二乗検定による統計的検証は行い、
      // 乱数性質に問題がないことは確認、理解した上で作っている
      // あくまで
      // 『ダイスを交換したり　悪い出目が偶然続いたときに　ダイスを空振りしてお祓いをしたくなる　今日のダイスは偏っている気がする』など
      // 人間の心理をターゲートとしたコマンドである
      //
      // このコマンドでダイスロール時に表示されるアイコンが変更されるがこれは視覚上演出であり
      // 空振りした回数やダイスの乱数とは無関係に差し替えている
      //
      // 別のオンラインセッションツールの「どどんとふむせる」のまそっぷ機能のオマージュであり(細部実装は異なる)
      //
      // 性質上　2021年エイプリールフールコマンドとして実装した
      // 実装意図はユーモアであることを記しておく

      .on('APRIL_MESSAGE', async event => {

        const chatMessage = ObjectStore.instance.get<ChatMessage>(event.data.messageIdentifier);
        if (!chatMessage || !chatMessage.isSendFromSelf || chatMessage.isSystem) { return; }

        const text: string = StringUtil.toHalfWidth(chatMessage.text);
        const splitText = text.split(/\s/);
        const gameSystem = await DiceBot.loadGameSystemAsync(chatMessage.tags ? chatMessage.tags[0] : '');

        const diceTable = this.getDiceTables() ;
        if ( !diceTable ) {return; }
        if ( splitText.length == 0 ) {return; }

        if ( splitText[0] == '#まそっぷ' || splitText[0] == '#エイプリル'){
          setTimeout(() => { this.alertAprilMessage(chatMessage); }, 10);
          return;
        }
        if ( splitText[0] != '#えいぷりる') { return; }

        Logger.debug('えいぷりる実行:' + splitText[0] + ':' + splitText[1] + ':' + splitText.length);

        let diceType = '2d6';
        let rollDiceType = 'd6';

        if ( splitText.length >= 2){
          const chkType = splitText[1].toLowerCase();
          if ( chkType == '1d4' || chkType == '4')       {diceType = '1d4';  rollDiceType = 'd4'; }
          if ( chkType == '1d6' || chkType == '6')       {diceType = '1d6';  rollDiceType = 'd6'; }
          if ( chkType == '2d6')                         {diceType = '2d6';  rollDiceType = 'd6'; }
          if ( chkType == '1d8'  || chkType == '8')      {diceType = '1d8';  rollDiceType = 'd8'; }
          if ( chkType == '1d10'  || chkType == '10')    {diceType = '1d10'; rollDiceType = 'd10'; }
          if ( chkType == '1d12'  || chkType == '12')    {diceType = '1d12'; rollDiceType = 'd12'; }
          if ( chkType == '1d20'  || chkType == '20')    {diceType = '1d20'; rollDiceType = 'd20'; }
          if ( chkType == '1d100'  || chkType == '100')  {diceType = '1d100'; rollDiceType = 'd100'; }
          if ( chkType == '0' ) { diceType = ''; }
        }

        Logger.debug('えいぷりる ダイスタイプ:' + diceType);

        const nowDiceImageIndex = PeerCursor.myCursor.diceImageIndex;
        let newDiceImageIndex = 0;

        const imageIndexMax = 3;
        if ( nowDiceImageIndex < 0){// 画像のランダム決定は標準乱数つかう
          newDiceImageIndex = Math.floor(Math.random() * ( imageIndexMax + 1) );
        }else{
          newDiceImageIndex = Math.floor(Math.random() * ( imageIndexMax ) );
          if ( nowDiceImageIndex <= newDiceImageIndex ) {
            newDiceImageIndex ++;
          }
        }

        PeerCursor.myCursor.diceImageType = diceType;
        if ( diceType == '' ){
          PeerCursor.myCursor.diceImageIndex = -1;
          setTimeout(() => { this.unDispDiceAprilMessage(chatMessage); }, 10);
          return;
        }else{
          PeerCursor.myCursor.diceImageIndex = newDiceImageIndex;
        }

        const changeFate0 = 100;

        let changeFate1 = Math.floor(Math.random() * 100) + 1; // 一度のロール量上限100による
        if ( changeFate1 < 1) { changeFate1 = 1; }
        if ( changeFate1 > 100) { changeFate1 = 100; }

        let changeFate2 = Math.floor(Math.random() * 100) + 1; // 一度のロール量上限100による
        if ( changeFate2 < 1) { changeFate2 = 1; }
        if ( changeFate2 > 100) { changeFate2 = 100; }

        let aprilRollDice = '';

        if ( diceType == '2d6' ){
          aprilRollDice = changeFate0 + rollDiceType + '+' + changeFate0 + rollDiceType + '+' +
                              changeFate1 + rollDiceType + '+' + changeFate1 + rollDiceType + '+' +
                              changeFate2 + rollDiceType + '+' + changeFate2 + rollDiceType ;
        }else{
          aprilRollDice = changeFate0 + rollDiceType + '+' + changeFate1 + rollDiceType + '+' + changeFate2 + rollDiceType ;
        }
        try {
          const regArray = /^((\d+)?\s+)?([^\s]*)?/ig.exec( aprilRollDice );
          const rollText: string = (regArray[3] != null) ? regArray[3] : text;

          const rollResult = await DiceBot.diceRollAsync(rollText, gameSystem);
          if (!rollResult.result) { return; }

          this.sendAprilMessage(rollResult, changeFate0 + changeFate1 + changeFate2 , chatMessage);
        } catch (e) {
          Logger.error(e);
        }

        return;
      });
  }

  private alertAprilMessage( originalMessage: ChatMessage) {
    const text = '「ちゃんと『#えいぷりる』ってよんでください！ダイス運下げますよっ！？」';

    const aprilMessage: ChatMessageContext = {
      identifier: '',
      tabIdentifier: originalMessage.tabIdentifier,
      originFrom: originalMessage.from,
      from: 'System',
      timestamp: originalMessage.timestamp + 1,
      imageIdentifier: 'april[01]',
      tag: 'system',
      name: '<えいぷりる>' ,
      text,
      messColor: originalMessage.messColor,
      imagePos: originalMessage.imagePos ? originalMessage.imagePos : null
    };

    const chatTab = ObjectStore.instance.get<ChatTab>(originalMessage.tabIdentifier);
    if (chatTab) { chatTab.addMessage(aprilMessage); }
  }


  private unDispDiceAprilMessage( originalMessage: ChatMessage) {
    const text = 'ダイス画像をデフォルト(非表示)にしました';

    const aprilMessage: ChatMessageContext = {
      identifier: '',
      tabIdentifier: originalMessage.tabIdentifier,
      originFrom: originalMessage.from,
      from: 'System',
      timestamp: originalMessage.timestamp + 1,
      imageIdentifier: 'april[00]',
      tag: 'system',
      name: '<えいぷりる>' ,
      text,
      messColor: originalMessage.messColor
    };

    const chatTab = ObjectStore.instance.get<ChatTab>(originalMessage.tabIdentifier);
    if (chatTab) { chatTab.addMessage(aprilMessage); }
  }

  private sendAprilMessage(rollResult: DiceRollResult, roollNum: number , originalMessage: ChatMessage) {
    const result: string = rollResult.result;
    const isSecret: boolean = rollResult.isSecret;

    if (result.length < 1) { return; }
    Logger.debug('result.length:' + result.length);

    const totalFate = result.match(/\d+$/);
    const text = '「まそっぷ！」えいぷりるは炎の剣で ' + roollNum + ' 連続でダイスを突いた → ' + totalFate + ' 運命が変わったかもしれない';

    const diceBotMessage: ChatMessageContext = {
      identifier: '',
      tabIdentifier: originalMessage.tabIdentifier,
      originFrom: originalMessage.from,
      from: 'System-BCDice',
      timestamp: originalMessage.timestamp + 1,
      imageIdentifier: 'april[00]',
      tag: 'system',
      name: '<BCDice：' + 'えいぷりる' + '>' ,
      text,
      messColor: originalMessage.messColor,
      imagePos: originalMessage.imagePos ? originalMessage.imagePos : null
    };

    if (originalMessage.to != null && 0 < originalMessage.to.length) {
      diceBotMessage.to = originalMessage.to;
      if (originalMessage.to.indexOf(originalMessage.from) < 0) {
        diceBotMessage.to += ' ' + originalMessage.from;
      }
    }
    const chatTab = ObjectStore.instance.get<ChatTab>(originalMessage.tabIdentifier);
    if (chatTab) { chatTab.addMessage(diceBotMessage); }
  }

  private targeted(gameCharacter: GameCharacter): boolean {
    return gameCharacter.targeted;
  }

  private targetedGameCharacterList( ): GameCharacter[]{
    let objects :GameCharacter[] = [];
    objects = ObjectStore.instance
        .getObjects<GameCharacter>(GameCharacter)
        .filter(character => this.targeted(character));
    // キャラクターグループの部位も対象に含める
    const groups = ObjectStore.instance.getObjects<GameCharacterGroup>(GameCharacterGroup);
    for (const group of groups) {
      for (const part of group.parts) {
        if (part.targeted && !objects.some(o => o.identifier === part.identifier)) {
          objects.push(part);
        }
      }
    }
    return objects;
  }

  private messageSendGameCharacter( from: string): GameCharacter{
    let object = ObjectStore.instance.get<GameCharacter>(from);
    if (object instanceof GameCharacter) {
      return object;
    }else{
      Logger.debug('キャラクタからの発信じゃありません');
      return null;
    }
  }

  /**
   * ターゲットがキャラクターグループの場合、その部位(子コマ)全員に展開する。
   * グループでなければ [object] 単独を返す。
   * これにより「グループをターゲットした t:HP-100」が全部位に反映される。
   */
  private expandGroupTarget(object: GameCharacter): GameCharacter[] {
    if (object instanceof GameCharacterGroup) {
      const parts = object.parts;
      return parts.length > 0 ? parts : [object];
    }
    return [object];
  }

  private checkResourceEditCommand( originalMessage: ChatMessage , messageTargetContext: ChatMessageTargetContext[]){

    let resourceByCharacter :ResourceByCharacter[] = [];
    let buffByCharacter :BuffByCharacter[] = [];

    let sendFromObject :GameCharacter = this.messageSendGameCharacter(originalMessage.sendFrom);
    let isSecret = false;

    for (const oneMessageTargetContext of messageTargetContext) {
      let text = ' ' + oneMessageTargetContext.text;
      let isMatch = text.match(/(\s[sSｓＳ][tTｔＴ]?[:：&＆])/i) ? true : false;
      if(isMatch){
        isSecret = true;
      }

      let text2 = text.replace(/(\s[sSｓＳ][tTｔＴ][:：])/i, ' t:');
      let text3 = text2.replace(/(\s[sSｓＳ][:：])/i, ' :');
      let text4 = text3.replace(/([tTｔＴ][:：])/gi, 't:');
      let text5 = text4.replace(/([tTｔＴ][&＆])/gi, 't&');
      let text6 = text5.replace(/([:：])/gi, ':');
      let text7 = text6.replace(/([&＆])/gi, '&');

      let splitText = text7.split(/\s/);
      // 拡張ダイスボット: 演算の前後のスペースでは切らない。「:HP-1d10 + 2d6」は「:HP-1d10+2d6」の一つのコマンドにする。
      splitText = this.joinSpacedOperations(splitText);

      let resourceCommand: string[] = [];
      let buffCommand: string[] = [];
      let allEditList: ResourceEdit[] = null;

      // 拡張ダイスボット: コロンなしの断片も、コマンドの間にあったときは順番の通りに振る（「1d10 :HP-$1」の 1d10 が $1 になる）。対象を何体も指定したときは最初の対象についてだけ。
      // コマンドが1つも無い行は今まで通りの経路が振る（二度振りにならないように、ここでは触らない）。
      const hasCommand = splitText.some(piece => /^(t?[:&][^:：&＆])+/i.test(piece));
      const plainPieces = hasCommand && this.extendedDiceBotOn() && oneMessageTargetContext === messageTargetContext[0];
      for (const chktxt of splitText) {
        Logger.debug('chktxt=' + chktxt);
        if ( chktxt.match(/^(t?[:&][^:：&＆])+/gi)){
          //正常。処理無し
        }else{
          if (plainPieces && chktxt.trim()) resourceByCharacter.push({ resourceCommand: chktxt, object: sendFromObject, plainRoll: true });
          continue;
        }

        let resultRes = chktxt.match(/t?:[^:：&＆]+/gi);
        let resultBuff = chktxt.match(/t?&[^:：&＆]+/gi);

        if ( resultRes ){
          for( let res of resultRes){
            // ターゲットがグループなら部位全員に展開
            for (const target of this.expandGroupTarget(oneMessageTargetContext.object)) {
              let resByCharacter :ResourceByCharacter = {
                resourceCommand: '',
                object: null,
              }
              resByCharacter.resourceCommand = res;
              resByCharacter.object = target;
              resourceByCharacter.push(resByCharacter);
            }
          }
        }
        if ( resultBuff ){
          for( let buff of resultBuff){
            // ターゲットがグループなら部位全員に展開
            for (const target of this.expandGroupTarget(oneMessageTargetContext.object)) {
              let bByCharacter :BuffByCharacter = {
                buffCommand: '',
                object: null,
              }
              bByCharacter.buffCommand = buff;
              bByCharacter.object = target;
              buffByCharacter.push(bByCharacter);
            }
          }
        }
      }
    }
    this.resourceEditProcess(sendFromObject, resourceByCharacter , buffByCharacter, originalMessage , isSecret);
  }

  resourceEditParseOption( text: string): ResourceEditOption{

    let ans: ResourceEditOption = {
      limitMinMax: false,
      zeroLimit: false,
      isErr: false
    };
    const mat = StringUtil.toHalfWidth(text).match(/([A-CE-Z]+)$/i);
    if (!mat) return ans;
    let option = mat[1];

    if (option.match(/L/i)){
      option = option.replace(/L/i, '');
      ans.limitMinMax = true;
    }

    if (option.match(/Z/i)){
      option = option.replace(/Z/i, '');
      ans.zeroLimit = true;
    }else{
      ans.zeroLimit = false;
    }

    if (option.length != 0){
      ans.isErr = true;
    }
    return ans;
  }

  private resourceCommandToEdit(oneResourceEdit: ResourceEdit, text: string, object: GameCharacter, targeted: boolean, rolls?: number[]): boolean{
    Logger.debug('リソース変更コマンド処理開始');
//    Logger.debug(object.name);
    oneResourceEdit.object = object;
    oneResourceEdit.targeted = targeted;
    const replaceText = ' ' + text.replace('：', ':').replace('＋', '+').replace('－', '-').replace('＝', '=').replace('＞', '>');

    Logger.debug('リソース変更：' + replaceText);
    const resourceEditRegExp = /[:]([^-+=>]+)([-+=>])(.*)/;
    const resourceEditResult = replaceText.match(resourceEditRegExp);
    if (resourceEditResult[2] != '>' && resourceEditResult[3] == '') { return false;}

    let chkNowOrMaxString: string = resourceEditResult[1];
    let reg1: string;
    let reg1HalfWidth: string;

    let namematch = chkNowOrMaxString.match(/(.+)([\^＾]$)/);
    let nowOrMax = '';
    if (namematch) {
      reg1 = namematch[1];
      reg1HalfWidth = StringUtil.toHalfWidth(reg1);
      oneResourceEdit.nowOrMax = 'max';
    }else{
      reg1 = resourceEditResult[1];
      reg1HalfWidth = StringUtil.toHalfWidth(reg1);
      oneResourceEdit.nowOrMax = 'now';
    }

    const reg2: string = resourceEditResult[2];
    oneResourceEdit.operator = reg2;                            // 演算符号

    if (object.chkChangeStatusName(reg1)){
      oneResourceEdit.target = reg1;                             // 操作対象検索文字タイプ生値
    }else if (object.chkChangeStatusName(reg1HalfWidth)){
      oneResourceEdit.target = reg1HalfWidth;                    // 操作対象検索文字半角化
    }else{
      return false; // 対象なし実行失敗
    }

    if ( oneResourceEdit.operator == '>' ){
      oneResourceEdit.replace = resourceEditResult[3];
    }else{
      let reg3: string = resourceEditResult[3].replace(/[A-CE-ZＡ-ＣＥ-Ｚ]+$/i, '');
      // 拡張ダイスボット: $n は、そのコマがこの発言の中で n 番目に振った出目。まだ無い番号はそのまま残る。
      const reg3Half: string = this.useRolls(StringUtil.toHalfWidth(reg3), rolls);
      // 使った出目は、あとで結果に $1(7) のように書くために、置き換える前の形で取っておく。
      oneResourceEdit.reuseText = reg3Half !== StringUtil.toHalfWidth(reg3) ? StringUtil.toHalfWidth(reg3) : '';
      const commandPrefix = oneResourceEdit.operator == '-' ? '-' : '';
      oneResourceEdit.command = commandPrefix + reg3Half + '+(1d1-1)';
      oneResourceEdit.expression = reg3Half;
      // 操作量C()とダイスロールが必要な場合分けをしないために+(1d1-1)を付加してダイスロール命令にしている

      Logger.debug( reg1 + '/' + reg2 + '/' + reg3 );
      reg3 = reg3.replace(/[A-CE-ZＡ-ＣＥ-Ｚ]+$/i, '');

      const optionCommand = this.resourceEditParseOption(resourceEditResult[3]);
      if (optionCommand.isErr){
        return false; // 実行失敗
      }
      oneResourceEdit.option = optionCommand;

      if (reg3Half.match(/\d[dD]/)) {
        oneResourceEdit.isDiceRoll = true;
      } else {
        oneResourceEdit.isDiceRoll = false;
      }
    }
    return true;
  }

  /** 「:HP-1d10 + 2d6」を「:HP-1d10+2d6」にする。演算子(+ -)と、その直後の数字・括弧・$n だけを前のコマンドに繋ぐ。
   *  演算の直後がそれ以外（「:HP-10 - コボルト」のような言葉）のときは、今まで通り読まないまま。Godot版の JoinSpacedOperations と同じ規則。 */
  private joinSpacedOperations(pieces: string[]): string[] {
    const joined: string[] = [];
    const isCommand = (text: string) => /^t?:/.test(text);
    // 繋ぐのは式の形をした断片だけ（数字・文字・演算子・括弧・ピリオド）。「-5点の毒」のような言葉は繋がない。
    const isOperand = (text: string) => /^[\d($][\w+\-*/().]*$/.test(text);
    const isOperator = (text: string) => text === '+' || text === '-';
    for (let n = 0; n < pieces.length; n++) {
      const piece = pieces[n];
      if (!piece) continue;
      const last = joined[joined.length - 1];
      if (last && isCommand(last)) {
        let next = n + 1;
        while (next < pieces.length && !pieces[next]) next++;
        const after = pieces[next] || '';
        if (piece.length > 1 && isOperator(piece[0]) && isOperand(piece.slice(1))) { joined[joined.length - 1] = last + piece; continue; }
        if (isOperator(piece) && isOperand(after)) { joined[joined.length - 1] = last + piece + after; n = next; continue; }
        if (/[+-]$/.test(last) && isOperand(piece)) { joined[joined.length - 1] = last + piece; continue; }
      }
      joined.push(piece);
    }
    return joined;
  }

  /** ダイスボットの結果の文字列（「DoubleCross : (2DX10+5) ＞ 8[4,8]+5 ＞ 13」）から、最後の整数を読む。
   *  末尾に言葉が続くとき（「… ＞ 13 ＞ 成功」）はその前の整数。整数が無ければ null。 */
  private botResultValue(result: string): number {
    const parts = result.split(' ＞ ');
    for (let n = parts.length - 1; n >= 1; n--) {
      if (/^[+-]?\d+$/.test(parts[n].trim())) return parseInt(parts[n], 10);
    }
    return null;
  }

  /** コマンドの式を振る。標準の書き方は今まで通り（符号を付けて +(1d1-1) を足した形）。
   *  それが読めず、卓が標準以外のダイスボットのときは、式をそのまま渡してみる（DX3rd の「2dx+5」など）。
   *  結果の最後の数が出目で、引くか足すかはコマンドの記号が決める。$n では1つのかたまりとして数える。どちらでも読めなければ false。 */
  private async rollEditCommand(edit: ResourceEdit, gameSystem: GameSystemClass): Promise<boolean> {
    try {
      const rollResult = await DiceBot.diceRollAsync(edit.command, gameSystem);
      const splitResult = rollResult.result.split(' ＞ ');
      if (rollResult.result && splitResult.length >= 2) {
        edit.diceResult = splitResult[splitResult.length - 2].replace(/\+\(1\[1\]\-1\)$/, '');
        const resultMatch = rollResult.result.match(/([-+]?\d+)$/); // 計算結果だけ格納
        edit.calcAns = parseInt(resultMatch[1], 10);
        edit.groups = this.rolledGroups(rollResult.result, edit.calcAns);
        return true;
      }
    } catch (e) {
      Logger.error(e);
    }
    if (!gameSystem || gameSystem.ID === 'DiceBot' || !edit.expression) return false;
    try {
      // 「:HP-(2dx+5)」のように括弧でくくってあるときは、括弧の中身でもう一度。
      const bare = edit.expression.replace(/^\((.*)\)$/, '$1');
      let rollResult = await DiceBot.diceRollAsync(edit.expression, gameSystem);
      let value = rollResult.result ? this.botResultValue(rollResult.result) : null;
      if (value === null && bare !== edit.expression) {
        rollResult = await DiceBot.diceRollAsync(bare, gameSystem);
        value = rollResult.result ? this.botResultValue(rollResult.result) : null;
        if (value !== null) edit.expression = bare;
      }
      if (value === null) return false;
      edit.calcAns = edit.operator === '-' ? -value : value;
      edit.groups = [value];
      edit.isDiceRoll = true;
      edit.reuseText = '';
      edit.diceResult = (edit.operator === '-' ? '-' : edit.operator) + '(' + edit.expression + ' → ' + value + ')';
      return true;
    } catch (e) {
      Logger.error(e);
    }
    return false;
  }

  /** コマンドを含む行にあった、コロンなしのロール（「1d10 :HP-$1」の 1d10、「2dx+5 :HP-$1」の 2dx+5）。
   *  拡張ダイスボットが効いている卓では、コマンドを含む行はこちらが振る。まだ使える $n があれば置き換えてから振り、
   *  結果は普通のロールと同じように出す。その最後の数を、この行のコマンドの $n の対象に加える（ひみつのロールは加えない）。 */
  private async rollPlainPiece(piece: ResourceByCharacter, sender: GameCharacter, all: ResourceByCharacter[], rolls: Map<GameCharacter, number[]>, gameSystem: GameSystemClass, originalMessage: ChatMessage) {
    const mine = this.rollsFor(rolls, sender);
    const shown = this.useRolls(piece.resourceCommand, mine, true);
    try {
      const rollResult = await DiceBot.diceRollAsync(this.useRolls(piece.resourceCommand, mine), gameSystem);
      if (!rollResult.result) return;
      if (shown !== piece.resourceCommand) {
        // 結果の先頭に書かれる式を、$1(7) の形で示す。
        const parts = rollResult.result.split(' ＞ ');
        parts[0] = gameSystem.ID + ' : (' + shown + ')';
        rollResult.result = parts.join(' ＞ ');
      }
      this.sendResultMessage(rollResult, originalMessage);
      const value = rollResult.isSecret ? null : this.botResultValue(rollResult.result);
      if (value === null || !rolls) return;
      const objects = all.filter(x => !x.plainRoll && x.object).map(x => x.object);
      if (sender) objects.push(sender);
      for (const object of new Set(objects)) {
        let list = rolls.get(object);
        if (!list) { list = []; rolls.set(object, list); }
        list.push(value);
      }
    } catch (e) {
      Logger.error(e);
    }
  }

  /** 拡張ダイスボットが効いているか。今見ている卓の設定に従う。分からなければ切れているものとする。 */
  private extendedDiceBotOn(): boolean {
    try {
      const table = TableSelecter.instance ? TableSelecter.instance.viewTable : null;
      return !!(table && table.extendedDiceBotEnabled);
    } catch (e) {
      return false;
    }
  }

  /** そのコマがこの発言の中で今までに振った出目。 */
  private rollsFor(rolls: Map<GameCharacter, number[]>, object: GameCharacter): number[] {
    return rolls && object ? (rolls.get(object) || []) : null;
  }

  /** そのコマンドが振ったダイスのかたまり（1d10、2d6 など）ごとの出目。結果の文字列は「8[8]+7[2,5]+1[1]-1」のように
   *  「かたまりの合計[中身]」と並ぶので、[ の直前の数を読む（k3[6,4,3] のように文字の後ろの [ は数えない）。
   *  ロールにするために足した 1d1（最後の 1[1]）は除く。 */
  private rolledGroups(result: string, amount: number): number[] {
    const groups: number[] = [];
    const details = result.split(' ＞ ');
    const pieces = /(?<![A-Za-z0-9])(\d+)\[/g;
    let match;
    while ((match = pieces.exec(details.length >= 2 ? details[details.length - 2] : ''))) groups.push(Number(match[1]));
    if (groups.length > 1) groups.pop();
    return groups.length ? groups : [Math.abs(amount)];
  }

  /** ダイスを振ったコマンドのかたまりを、あとで $1, $2 … で使えるように取っておく。符号は付けない: $n は「振れた量」で、引くか足すかはそのコマンドの記号が決める。 */
  private keepRoll(rolls: Map<GameCharacter, number[]>, object: GameCharacter, edit: ResourceEdit) {
    if (!rolls || !object || !edit || !edit.isDiceRoll || !edit.diceResult) return;
    let list = rolls.get(object);
    if (!list) { list = []; rolls.set(object, list); }
    for (const value of edit.groups || []) list.push(value);
  }

  /** $n を、この発言の中で n 番目に振った出目に置き換える。括弧を付けて、前後の式と混ざらないようにする。 */
  private useRolls(text: string, rolls: number[], forShow: boolean = false): string {
    if (!rolls || rolls.length < 1) return text;
    return text.replace(/[$]([0-9]+)/g, (whole, digits) => {
      const value = rolls[Number(digits) - 1];
      if (value === undefined) return whole;
      return forShow ? '$' + digits + '(' + value + ')' : '(' + value + ')';
    });
  }

  /** 結果の一文に、使った出目を $1(7) のように書く。 */
  private showRolls(edit: ResourceEdit, rolls: number[]) {
    // 引くときは結果の前後に符号が要る。振った出目のときは出目自身が '-5' の形で来るので、ここで揃える。
    if (edit.reuseText) edit.diceResult = (edit.operator === '-' ? '-' : '') + this.useRolls(edit.reuseText, rolls, true);
  }

  defaultResourceEdit(): ResourceEdit{
    let oneResourceEdit: ResourceEdit = {
      target: '',
      operator: '',
      diceResult: '',
      command: '',
      replace: '',
      isDiceRoll: false,
      calcAns: 0,
      reuseText: '',
      nowOrMax: 'now',
      option : null,
      object : null,
      targeted : false
    };
    return oneResourceEdit;
  }


  async resourceEditProcess(sendFromObject , resourceByCharacter: ResourceByCharacter[], buffByCharacter: BuffByCharacter[], originalMessage: ChatMessage, isSecret: Boolean){

    const allEditList: ResourceEdit[] = [];
    const gameSystem = await DiceBot.loadGameSystemAsync(originalMessage.tags ? originalMessage.tags[0] : '');

    // 拡張ダイスボットが効いている卓では、同じ発言の中で振った出目を $1, $2 … で使い回せる。数えるのはダイスのかたまりごと（1d10+2d6 は2つ）。
    const rolls: Map<GameCharacter, number[]> = this.extendedDiceBotOn() ? new Map() : null;

    let targetObjects: GameCharacter[] = [];
    Logger.debug('resourceEditProcess');
    let failed = false;
    for ( const res of resourceByCharacter ){
      if (failed && !res.plainRoll) continue;
      if (res.plainRoll) { await this.rollPlainPiece(res, sendFromObject, resourceByCharacter, rolls, gameSystem, originalMessage); continue; }
      let oneText = res.resourceCommand;
      let targeted = oneText.match(/^t:/i) ? true :false;
      let obj :GameCharacter;
      if (targeted) {
        let object = res.object;
        let oneResourceEdit: ResourceEdit = this.defaultResourceEdit();
        if ( !this.resourceCommandToEdit(oneResourceEdit, oneText, object, targeted, this.rollsFor(rolls, object)) ){ failed = true; continue; }
        if (oneResourceEdit.operator != '>') {
          // ダイスロール及び四則演算。標準の書き方が読めなければ、ゲーム固有の書き方としてもう一度試す。
          if (!(await this.rollEditCommand(oneResourceEdit, gameSystem))) { failed = true; }
        }
        if (failed) continue;
        this.showRolls(oneResourceEdit, this.rollsFor(rolls, object));
        this.keepRoll(rolls, object, oneResourceEdit);
        allEditList.push( oneResourceEdit);
      }else{
        if( sendFromObject == null) {
          obj = null;
          Logger.debug('キャラクターでないリソースは操作できません');
          return;
        }else{
          obj = sendFromObject;
          let oneResourceEdit: ResourceEdit = this.defaultResourceEdit();
          if ( !this.resourceCommandToEdit(oneResourceEdit, oneText, obj, targeted, this.rollsFor(rolls, obj)) ){ failed = true; continue; }
          if (oneResourceEdit.operator != '>') {
            // ダイスロール及び四則演算。標準の書き方が読めなければ、ゲーム固有の書き方としてもう一度試す。
            if (!(await this.rollEditCommand(oneResourceEdit, gameSystem))) { failed = true; }
          }
          if (failed) continue;
          this.showRolls(oneResourceEdit, this.rollsFor(rolls, obj));
          this.keepRoll(rolls, obj, oneResourceEdit);
          allEditList.push( oneResourceEdit);
        }
      }
    }

    let repBuffCommandList: BuffEdit[] = [];
    for ( const buff of buffByCharacter ){
      let oneText = buff.buffCommand;
      let targeted = oneText.match(/^t&/i) ? true :false;
      let obj :GameCharacter;
      if (targeted) {
        let object = buff.object;
        const replaceText = oneText.replace('＆', '&').replace(/＋$/, '+').replace(/－$/, '-');
        let oneBuffEdit: BuffEdit = {
          command: replaceText,
          object : object,
          targeted : targeted
        };
        repBuffCommandList.push(oneBuffEdit);
      }else{
        if( sendFromObject == null) {
          obj = null;
          Logger.debug('キャラクターでないものに対してバフ操作はできません');
          return;
        }else{
          const replaceText = oneText.replace('＆', '&').replace(/＋$/, '+').replace(/－$/, '-');
          let oneBuffEdit: BuffEdit = {
            command: replaceText,
            object : sendFromObject,
            targeted : targeted
          };
          repBuffCommandList.push(oneBuffEdit);
        }
      }
    }

    // 読めないコマンドがあったときは、この発言のリソースを何も変えない（コロンなしのロールはすでに振って出している）。
    if (failed) return;
    this.resourceBuffEdit( allEditList , repBuffCommandList, originalMessage, isSecret);
    return;
  }

  /** &!構文で自動計算バフを付与 */
  private autoBuffEdit(buff: BuffEdit, character: GameCharacter): string {
    let command = buff.command;
    let text = '';
    if (buff.targeted) {
      text += '[' + character.name + '] ';
    }

    // &!を削除してパース
    const payload = command.replace(/^[tTｔＴ]?&!/i, '');
    const parts = payload.split('/');

    if (parts.length < 5) {
      return text + '⚠️&!構文エラー: &!効果名/対象ステータス/操作/値/R が必要です    ';
    }

    const name = parts[0];
    const targetStat = parts[1];
    const opStr = parts[2].toLowerCase();
    const value = parseInt(parts[3]) || 0;
    const rounds = parseInt(parts[4]) || 3;
    const timingStr = parts.length > 5 ? parts[5].toLowerCase() : 'round_end';
    const triggerName = parts.length > 6 ? parts[6] : '';

    // 操作マッピング
    const opMap: { [key: string]: AutoBuffOperation } = {
      'add': 'add', 'append': 'append', 'current': 'current',
      'replace': 'replace', 'create': 'create', 'palette': 'palette'
    };
    const operation = opMap[opStr] || 'add';

    // タイミングマッピング
    let expireTiming: BuffExpireTiming = 'round_end';
    if (timingStr === 'turn_start') expireTiming = 'turn_start';
    else if (timingStr === 'turn_end') expireTiming = 'turn_end';

    // トリガーキャラ解決
    let triggerIdentifier = '';
    let resolvedTriggerName = '';
    if (expireTiming !== 'round_end') {
      if (triggerName) {
        const triggerChar = this.findCharacterByName(triggerName);
        if (triggerChar) {
          triggerIdentifier = triggerChar.identifier;
          resolvedTriggerName = triggerChar.name;
        }
      } else {
        triggerIdentifier = buff.object.identifier;
        resolvedTriggerName = buff.object.name;
      }
    }

    // バフ付与
    const newId = character.applyAutoBuff(
      name,
      operation === 'palette' ? '' : targetStat,
      operation,
      value,
      rounds,
      'リソース',
      'numberResource',
      triggerIdentifier || undefined,
      resolvedTriggerName || undefined,
      expireTiming
    );

    if (newId) {
      text += `バフ付与: ${name}`;
      if (operation !== 'palette' && operation !== 'create') {
        text += ` ${targetStat}${value >= 0 ? '+' : ''}${value}`;
      }
      text += ` ${rounds}R`;
      if (expireTiming !== 'round_end') {
        text += ` (${expireTiming === 'turn_start' ? '手番開始' : '手番終了'}: ${resolvedTriggerName})`;
      }
    } else {
      text += `⚠️バフ付与失敗: ${name}`;
    }
    text += '    ';
    return text;
  }

  /** 名前でキャラクターを検索（完全一致優先、次に部分一致） */
  private findCharacterByName(name: string): GameCharacter {
    const characters = ObjectStore.instance.getObjects<GameCharacter>(GameCharacter);
    let found = characters.find(c => c.name === name);
    if (found) return found;
    found = characters.find(c => c.name.includes(name) || name.includes(c.name));
    return found || null;
  }

  private resourceTextEdit(edit: ResourceEdit, character: GameCharacter): string{
    character.setStatusText(edit.target, edit.replace);
    let ansText = edit.target + '＞' + edit.replace + '    ';
    return ansText;
  }

  private resourceEdit(edit: ResourceEdit, character: GameCharacter): string{
    let optionText = '';
    let oldNum = 0;
    let newNum = 0;
    let maxNum = null;
    let nowOrMax = edit.nowOrMax;

    maxNum = character.getStatusValue(edit.target, 'max');
    if(nowOrMax == 'max' && maxNum == null) {
      nowOrMax = 'now';
    }
    if(nowOrMax == 'now') {
      oldNum = character.getStatusValue(edit.target, 'now');
    }else{
      oldNum = character.getStatusValue(edit.target, 'max');
    }

    if (edit.operator == '=') {
      newNum = edit.calcAns;
    } else {
      const flag = edit.option.zeroLimit;
      if (flag && edit.operator == '+' && (edit.calcAns < 0)) {
        newNum = oldNum + 0;
        optionText = '(0制限)';
      }else if (flag && edit.operator == '-' && (edit.calcAns > 0)) {
        newNum = oldNum + 0;
        optionText = '(0制限)';
      }else{
        newNum = oldNum + edit.calcAns;
      }
    }

    if (edit.option.limitMinMax && maxNum != null){
      if (newNum > maxNum && nowOrMax == 'now'){
        newNum = maxNum;
        optionText = '(最大)';
      }
      if (newNum < 0 ){
        newNum = 0;
        optionText = '(最小)';
      }
    }

    if(nowOrMax == 'now') {
      character.setStatusValue(edit.target, 'now', newNum);
    }else{
      character.setStatusValue(edit.target, 'max', newNum);
    }

    const operatorText = edit.operator == '-' ? '' : edit.operator;
    const changeMax = nowOrMax == 'max' ? '(最大値)' : '';
    const ansText = edit.target + changeMax + ':' + oldNum + operatorText + edit.diceResult + '＞' + newNum + optionText + '    ';
    return ansText;
  }

  private buffEdit(buff: BuffEdit, character: GameCharacter): string{
    let command = buff.command;
    let text = '';
    if (buff.targeted) {
      text += '[' + character.name + '] ';
    }
    // === 自動計算バフ付与 (&!) ===
    if (command.match(/^[tTｔＴ]?&!/i)) {
      return this.autoBuffEdit(buff, character);
    }
    if ( command.match(/^[tTｔＴ]?&[RＲrｒ]-$/i) ){
      character.decreaseBuffRound();
      text += 'バフRを減少';
      text += '    ';
    }else if ( command.match(/^[tTｔＴ]?&[RＲrｒ][+]$/i) ){
      character.increaseBuffRound();
      text += 'バフRを増加';
      text += '    ';
    }else if ( command.match(/^[tTｔＴ]?&[DＤdｄ]$/i) ){
      character.deleteZeroRoundBuff();
      text += '0R以下のバフを消去';
      text += '    ';
    }else if ( command.match(/^[tTｔＴ]?&.+-$/i) ){
      let match = command.match(/^[tTｔＴ]?&(.+)-$/i);
      Logger.debug('match' + match);
      const reg1 = match[1];
      if (character.deleteBuff(reg1) ){
        text += reg1 + 'を消去';
        text += '    ';
      }
    }else{
      const splittext = command.replace(/^[tTｔＴ]?&/i, '').split('/');
      let round = null;
      let sub = '';
      let buffname = '';
      let bufftext = '';
      buffname = splittext[0];
      bufftext = splittext[0];
      if ( splittext.length > 1){ sub = splittext[1]; bufftext = bufftext + '/' + splittext[1]; }
      if ( splittext.length > 2){ 
        if( splittext[2] ){
          round = parseInt(splittext[2]);
          if( Number.isNaN(round)){
            round = 3;
          }
        }else{
          round = 3;
        }bufftext = bufftext + '/' + round + 'R';
      }

      character.addBuffRound(buffname, sub, round);
      text += 'バフを付与 ' + bufftext;
      text += '    ';
    }
    return text;
  }

  private resourceBuffEdit( allEditList: ResourceEdit[] , buffList: BuffEdit[], originalMessage: ChatMessage , isSecret: Boolean){
    let isTarget: Boolean = false;
    let text = '';
// リソース処理
    let isDiceRoll = false;
    let character: GameCharacter;
    for ( let edit of allEditList) {
      character = edit.object;
      if ( edit.targeted) {
        text += '['+ character.name +'] ';
      }
      if (edit.operator == '>'){
        text += this.resourceTextEdit(edit, character);
      }else{
        text += this.resourceEdit(edit, character);
      }
      if ( edit.isDiceRoll ) { isDiceRoll = true; }
    }
// バフ処理
    for ( let buff of buffList) {
      character = buff.object;
      text += this.buffEdit(buff, character);
    }
    text = text.replace(/\s\s\s\s$/, '');

    if ( text == '')return;
    let fromText;
    let nameText;
    if ( isDiceRoll ){
      fromText = 'System-BCDice';
      nameText = '<BCDice：' + originalMessage.name + '>';
    }else{
      fromText = 'System';
      nameText = originalMessage.name;
    }
    const resourceMessage: ChatMessageContext = {
      identifier: '',
      tabIdentifier: originalMessage.tabIdentifier,
      originFrom: originalMessage.from,
      from: fromText,
      timestamp: originalMessage.timestamp + 2,
      imageIdentifier: PeerCursor.myCursor.diceImageIdentifier ,
      tag: isSecret ? 'system secret': 'system',
      name: nameText,
      text,
      messColor: originalMessage.messColor
    };
    const chatTab = ObjectStore.instance.get<ChatTab>(originalMessage.tabIdentifier);
    if (chatTab) { chatTab.addMessage(resourceMessage); }

    // リソース操作＋ダイスロールの場合もカットイン発動
    if (isDiceRoll && !isSecret) {
      Logger.debug('DiceCutIn: resourceBuffEdit cutin trigger, contextText=' + originalMessage.text);
      const cutInLauncher = ObjectStore.instance.get<CutInLauncher>('CutInLauncher');
      if (cutInLauncher) {
        cutInLauncher.diceRollCutIn(text, originalMessage.text);
      }
    }
  }

  private sendResultMessage(rollResult: DiceRollResult, originalMessage: ChatMessage, multiTargetOption?: string) {
    let result: string = rollResult.result;
    const isSecret: boolean = rollResult.isSecret;

    if (result.length < 1) { return; }
    Logger.debug('result.length:' + result.length);
    result = result.replace(/[＞]/g, s => '→').trim();

    const diceBotMessage: ChatMessageContext = {
      identifier: '',
      tabIdentifier: originalMessage.tabIdentifier,
      originFrom: originalMessage.from,
      from: 'System-BCDice',
      timestamp: originalMessage.timestamp + 1,
      imageIdentifier: PeerCursor.myCursor.diceImageIdentifier ,
      tag: isSecret ? 'system secret' : 'system',
      name: isSecret ? '<Secret-BCDice：' + originalMessage.name + '>' : '<BCDice：' + originalMessage.name + '>',
      text: multiTargetOption? result + multiTargetOption : result,
      messColor: originalMessage.messColor
    };

    if (originalMessage.to != null && 0 < originalMessage.to.length) {
      diceBotMessage.to = originalMessage.to;
      if (originalMessage.to.indexOf(originalMessage.from) < 0) {
        diceBotMessage.to += ' ' + originalMessage.from;
      }
    }
    const chatTab = ObjectStore.instance.get<ChatTab>(originalMessage.tabIdentifier);
    if (chatTab) { chatTab.addMessage(diceBotMessage); }

    // ダイスロール汎用カットイン発動
    if (!isSecret) {
      Logger.debug('DiceCutIn: sendResultMessage cutin trigger, contextText=' + originalMessage.text);
      // 構造化データを直接イベント通知（アドバンスモード用）
      EventSystem.trigger('DICE_CUT_IN_STRUCTURED', {
        rollResult,
        messageIdentifier: originalMessage.identifier
      });
      // CutInLauncher経由（サイドメニューカットイン用）
      const cutInLauncher = ObjectStore.instance.get<CutInLauncher>('CutInLauncher');
      if (cutInLauncher) {
        cutInLauncher.diceRollCutIn(result, originalMessage.text, diceBotMessage.to, rollResult);
      } else {
        Logger.debug('DiceCutIn: CutInLauncher not found!');
      }
    }
  }

  // GameObject Lifecycle
  onStoreRemoved() {
    super.onStoreRemoved();
    EventSystem.unregister(this);
  }

}
