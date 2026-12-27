/** 采音来源和识别引擎共用的边界；PCM 为 16 kHz、单声道、signed 16-bit little-endian。 */
export const SPEECH_AUDIO = { sampleRate: 16000, channels: 1, encoding: 'pcm_s16le' } as const;
export type SpeechState = 'idle' | 'starting' | 'listening' | 'finishing';
export type SpeechEndReason = 'stopped' | 'silence' | 'cancelled' | 'error';
/** partial/final 都是本次会话的完整文本快照，不能逐条拼接。 */
export type SpeechEvent = { sessionId: string } & (
  | { type: 'ready' }
  | { type: 'input_end'; reason: 'stopped' | 'silence' }
  | { type: 'partial' | 'final'; text: string }
  /** 收音音量 0–1，录音中约每 0.1 秒一次、没变不发；只给界面画反馈。 */
  | { type: 'level'; value: number }
  | { type: 'error'; code: string; message: string }
  | { type: 'end'; reason: SpeechEndReason }
);
export type SpeechCommand =
  | { op: 'start'; sessionId: string; source: 'microphone' | 'external'; locale: string }
  | { op: 'append'; sessionId: string; pcm: string }
  | { op: 'finish' | 'cancel'; sessionId: string };
/** 设置页的语音权限行；字由 Mac 壳给，action 为 null 表示已允许、没东西可点。 */
export type SpeechPermission = { id: 'microphone' | 'speech'; label: string; granted: boolean; state: string; action: string | null };
/** 两个命令都回最新的 SpeechPermission[]。grant：没问过就弹系统框，拒过就打开系统设置那页。 */
export type SpeechPermissionCommand = { op: 'permissions' } | { op: 'grant'; permission: SpeechPermission['id'] };
/** Native bridge 是当前适配器；未来挂件可经已认证的 core 传输映射同一组命令/事件。 */
export interface SpeechTransport {
  postMessage(command: SpeechCommand | SpeechPermissionCommand): Promise<unknown>;
}
