/** 元跑在哪种电脑上：看板和元的话里怎么叫系统里的东西、哪些本事这种电脑上有。随 GET /api/meta 给看板。 */
export type MachineInfo = {
  os: 'mac' | 'windows';
  /** 这台 Mac / 这台电脑。 */
  computer: string;
  /** 系统的文件管理器：访达 / 文件资源管理器。 */
  files: string;
  /** 系统里存密钥的地方：钥匙串 / 密钥库。 */
  vault: string;
  /** 没有的本事看板不画、元的工具里也不给。sandbox：工人能关进沙盒；computer：能看屏幕、操作应用；transcribe：语音条能在本机转成字。 */
  can: { sandbox: boolean; computer: boolean; transcribe: boolean };
};
