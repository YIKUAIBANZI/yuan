import { RefreshClaude } from './refresh-claude.tsx';
import { useId, useRef } from 'react';
import type { ClipboardEvent, CSSProperties, FormEvent, KeyboardEvent, ReactNode, RefObject, SyntheticEvent } from 'react';
import type { ConversationView, SpeechState } from '@yuan/shared';
import { AttachButton, FileChips, type HeldFolder } from './attach.tsx';
import type { HighlightSegment, GhostPreview, SuggestionGroup, SuggestionItem } from './composer-commands.ts';
import { Icon } from './icon.tsx';
import { SpeechLine } from './speech-line.tsx';
import { menuKeys, menuToggled } from './menu.tsx';
import { TooLong } from './too-long.tsx';

export type CommandMenuView = {
  open: boolean;
  listboxId: string;
  activeId: string | undefined;
  activeIndex: number;
  groups: SuggestionGroup[];
  onPick: (item: SuggestionItem) => void;
  onHover: (index: number) => void;
};

/** 点话筒、停止钮不抢输入框的焦点：听写时回车、Esc 照样落在框里。 */
const keepFocus = (event: { preventDefault: () => void }) => event.preventDefault();

/** 输入框一行：加号、（直连对话的）模型胶囊、字、发送；正在回的那句和挂着的文件在框里。不用 hook：看板单测直接调它拿到里面的框和表单。 */
export function Composer({ away, below, live, onLatest, reply, onClearReply, steerTitle, onClearSteer, above, waiting, onSubmit, dropOver,
  files, folders, onRemoveFile, onRemoveFolder, onFiles, textareaRef, label, placeholder, draft, onDraft, onKeyDown, onPaste, onSelect,
  locating, over = 0, working, onStop, mic = true, onMic, speechState = 'idle', speechPartial = '', speechAround = ['', ''], speechLevelRef, capsule, error, highlights, backdropRef, commandMenu, ghost }: {
  away: boolean; below: boolean; live: boolean; onLatest: () => void;
  /** 正在回的那句：回谁、引的哪段。 */
  reply: { who: string; quote: string } | null; onClearReply: () => void; steerTitle: string | null; onClearSteer: () => void;
  /** 贴在框上面的卡（审批、等你），在表单外：卡里自己有表单。 */
  above: ReactNode; waiting: boolean; onSubmit: (event: FormEvent) => void; dropOver: boolean;
  files: File[]; folders: HeldFolder[]; onRemoveFile: (index: number) => void; onRemoveFolder: (key: string) => void; onFiles: (files: File[]) => void;
  textareaRef: RefObject<HTMLTextAreaElement | null>; label: string; placeholder: string; draft: string; onDraft: (text: string) => void;
  onKeyDown: (event: KeyboardEvent<HTMLTextAreaElement>) => void; onPaste: (event: ClipboardEvent<HTMLTextAreaElement>) => void;
  onSelect?: (cursor: number) => void;
  locating: boolean;
  /** 要发出去的那段超了上限几个字：超着不发。 */
  over?: number; working: boolean; onStop: () => void;
  /** 这台电脑上用不了语音输入就不画话筒。 */
  mic?: boolean; onMic: () => void;
  speechState?: SpeechState; speechPartial?: string;
  speechAround?: [before: string, after: string];
  /** 录音时的音量，0–1。 */
  speechLevelRef?: RefObject<number>;
  /** 直连对话的模型胶囊；元和 bot 的对话没有，换模型去设置或跟元说。 */
  capsule: ReactNode; error: string;
  highlights?: HighlightSegment[]; backdropRef?: RefObject<HTMLDivElement | null>;
  /** 服务端驱动的 WAI-ARIA Combobox 候选浮层。 */
  commandMenu?: CommandMenuView;
  /** 单行命令头的行内灰字补全预览（Ghost Text）。 */
  ghost?: GhostPreview | null;
}) {
  const filled = draft.trim() !== '' || files.length > 0 || folders.length > 0;
  const menuOpen = commandMenu?.open ?? false;
  let flatIndex = 0;
  return <div className="composer-dock">
    {(away || !live) && <button type="button" className="to-latest" aria-label="回到最新" title="回到最新" data-unread={below && live ? '' : undefined} onClick={onLatest}><Icon name="chevron" /></button>}
    {above}
    <form className="composer" data-waiting={waiting} onSubmit={onSubmit}>
      {menuOpen && commandMenu && <div id={commandMenu.listboxId} className="composer-suggest" role="listbox" aria-label="命令与指派建议">
        {commandMenu.groups.map(group => <div key={group.title} className="composer-suggest-group" role="group" aria-label={group.title}>
          <p className="composer-suggest-title">{group.title}</p>
          {group.items.map(item => {
            const index = flatIndex++;
            const optionId = `${commandMenu.listboxId}-${item.id}`;
            const selected = index === commandMenu.activeIndex;
            return <button key={item.id} id={optionId} type="button" role="option" aria-selected={selected}
              className="composer-suggest-item" data-active={selected ? '' : undefined}
              onMouseDown={event => { event.preventDefault(); commandMenu.onPick(item); }}
              onMouseEnter={() => commandMenu.onHover(index)}>
              <span className="composer-suggest-label">{item.label}</span>
              {item.description && <span className="composer-suggest-desc">{item.description}</span>}
              {item.badge && <span className="composer-suggest-badge">{item.badge}</span>}
            </button>;
          })}
        </div>)}
      </div>}
      {steerTitle !== null && <p className="composer-chip">→ {steerTitle}<button className="chip-x" type="button" aria-label="不补给这个任务" onClick={onClearSteer}><Icon name="close" /></button></p>}
      <div className="bar composer-row" data-drop={dropOver ? '' : undefined}>
        {reply && <div className="composer-reply">
          <div className="composer-reply-body">
            <p className="composer-reply-who">{reply.who}</p>
            <p className="composer-reply-quote">{reply.quote}</p>
          </div>
          <button className="chip-x" type="button" aria-label="取消回复" title="取消回复" onClick={onClearReply}><Icon name="close" /></button>
        </div>}
        <FileChips files={files} folders={folders} onRemove={onRemoveFile} onRemoveFolder={onRemoveFolder} />
        <div className="composer-line">
          <AttachButton onFiles={onFiles} />
          {capsule}
          <div className="composer-field" data-speech={speechState === 'idle' ? undefined : speechState}>
            {(highlights || ghost) && <div ref={backdropRef} className="composer-backdrop" aria-hidden="true">
              {(highlights ?? [{ text: draft }]).map((seg, index) => seg.kind ? <mark key={index} className="composer-hl" data-kind={seg.kind}>{seg.text}</mark> : seg.text)}
              {ghost && <span className="composer-ghost-suffix">{ghost.suffix}</span>}
              {!ghost && draft.endsWith('\n') && '\u200b'}
            </div>}
            <textarea ref={textareaRef} className="bar-input composer-input" role="combobox" aria-autocomplete="both"
              aria-expanded={menuOpen} aria-controls={menuOpen ? commandMenu?.listboxId : undefined}
              aria-activedescendant={menuOpen ? commandMenu?.activeId : undefined}
              aria-label={label} placeholder={placeholder} rows={1}
              value={draft}
              onChange={event => { onDraft(event.target.value); onSelect?.(event.target.selectionStart ?? event.target.value.length); }}
              onSelect={event => onSelect?.(event.currentTarget.selectionStart ?? draft.length)}
              onScroll={event => { if (backdropRef?.current) backdropRef.current.scrollTop = event.currentTarget.scrollTop; }}
              onKeyDown={onKeyDown} onPaste={onPaste} autoFocus />
            {speechState !== 'idle' && speechLevelRef && <SpeechLine state={speechState} partial={speechPartial} around={speechAround} levelRef={speechLevelRef} />}
            {speechState !== 'idle' && <p className={speechState === 'starting' && draft === '' ? 'speech-wait' : 'visually-hidden'} role="status" aria-live="polite">{speechPartial || (speechState === 'starting' ? '正在准备麦克风…' : speechState === 'finishing' ? '正在转写…' : '正在听…')}</p>}
          </div>
          {mic && speechState === 'idle' && (filled || working) && <button key="mic" type="button" className="icon-btn composer-tool" aria-label="语音输入" title="语音输入" onMouseDown={keepFocus} onClick={onMic}><Icon name="mic" /></button>}
          {/* 右端的发送和停是同一个钮（同一个 key）：在回的时候打了字就是要补充，换成发送；发走或删空换回停，都不重新弹一下。 */}
          {speechState !== 'idle'
            ? <button key="mic" type="button" className="bar-go bar-stop composer-stop" aria-label={speechState === 'starting' ? '取消语音输入' : '停止语音输入'}
              title={speechState === 'starting' ? '取消语音输入' : '停止语音输入'} disabled={speechState === 'finishing'} onMouseDown={keepFocus} onClick={onMic}><Icon name="stop" /></button>
            : filled || working
            ? <button key="go" className={filled ? 'bar-go composer-send' : 'bar-go bar-stop composer-stop'} type={filled ? 'submit' : 'button'}
              aria-label={filled ? '发送' : '停'} title={filled ? '发送' : '停'} disabled={filled && (locating || over > 0)} onClick={filled ? undefined : onStop}>
              <Icon name={filled ? 'send' : 'stop'} />
            </button>
            : mic && <button key="mic" type="button" className="icon-btn composer-tool" aria-label="语音输入" title="语音输入" onMouseDown={keepFocus} onClick={onMic}><Icon name="mic" /></button>}
        </div>
      </div>
      <TooLong over={over} />
      {error && <p className="form-error" role="alert">{error}</p>}
    </form>
  </div>;
}

/** 胶囊点开的菜单：popover 挂在胶囊上；点了一项先收起再做。 */
function useCapsuleMenu() {
  const id = useId();
  const anchor = `--capsule-${id.replace(/[^a-zA-Z0-9]/g, '')}`;
  const menu = useRef<HTMLDivElement>(null);
  return {
    button: { popoverTarget: id, style: { anchorName: anchor } as CSSProperties },
    menu: { ref: menu, id, style: { positionAnchor: anchor } as CSSProperties, onKeyDown: menuKeys, onToggle: (event: SyntheticEvent<HTMLDivElement>) => menuToggled(event) },
    close: (run: () => void) => { menu.current?.hidePopover(); run(); },
  };
}

/** 直连对话的模型胶囊：写着这条对话用的型号和档位，点开换；「默认」是跟模型页里那一家的默认走。Claude 列不出型号时仍能重试。 */
export function AgentCapsule({ agent, onPick, refresh }: { refresh: () => Promise<string | null>; agent: NonNullable<ConversationView['agent']>; onPick: (pick: { model: string | null; effort: string | null }) => void }) {
  const { button, menu, close } = useCapsuleMenu();
  if (agent.models.length === 0 && agent.id !== 'claude') return null;
  const model = agent.models.find(m => m.id === agent.model) ?? null;
  const text = [model?.label ?? '默认', agent.effort].filter(Boolean).join(' · ');
  return <>
    <button type="button" className="capsule" aria-haspopup="menu" aria-label={`模型：${text}`} {...button}>
      <span className="capsule-text">{text}</span><Icon name="chevron" />
    </button>
    <div popover="auto" className="menu capsule-menu" role="menu" aria-label="模型" {...menu}>
      {agent.id === 'claude' && <RefreshClaude menu refresh={refresh} />}
      <div className="capsule-models" role="group" aria-label="型号">
        <button type="button" className="menu-item" role="menuitemradio" aria-checked={model === null}
          onClick={() => close(() => { if (model !== null) onPick({ model: null, effort: null }); })}>
          <span className="menu-check"><Icon name="check" /></span>默认
        </button>
        {agent.models.map(m => <button key={m.id} type="button" className="menu-item" role="menuitemradio" aria-checked={m.id === model?.id}
          onClick={() => close(() => { if (m.id !== model?.id) onPick({ model: m.id, effort: m.efforts.includes(agent.effort ?? '') ? agent.effort : null }); })}>
          <span className="menu-check"><Icon name="check" /></span>{m.label}
        </button>)}
      </div>
      {model && model.efforts.length > 0 && <div className="capsule-efforts" role="group" aria-label="档位">
        {model.efforts.map(e => <button key={e} type="button" className="menu-item" role="menuitemradio" aria-checked={e === agent.effort}
          onClick={() => close(() => { if (e !== agent.effort) onPick({ model: model.id, effort: e }); })}>
          <span className="menu-check"><Icon name="check" /></span>{e}
        </button>)}
      </div>}
    </div>
  </>;
}
