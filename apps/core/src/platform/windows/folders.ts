import { statSync } from 'node:fs';
import { readdir } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, normalize } from 'node:path';
import type { FolderPort } from '../types.ts';
import { powershell } from './host.ts';

// 5.1 自带的 FolderBrowserDialog 是老式的树，不能粘贴路径；这里直接用资源管理器那种。
// 挂在一个置顶的透明窗口下面，不然它会开在浏览器后面。
const PICK = `Add-Type -AssemblyName System.Windows.Forms
Add-Type @'
using System; using System.Runtime.InteropServices;
[ComImport, Guid("DC1C5A9C-E88A-4dde-A5A1-60F82A20AEF7")] class Dialog {}
[ComImport, Guid("42f85136-db7e-439c-85f1-e4075d135fc8"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
interface IFileDialog {
  [PreserveSig] int Show(IntPtr owner);
  void SetFileTypes(uint n, IntPtr types); void SetFileTypeIndex(uint i); void GetFileTypeIndex(out uint i);
  void Advise(IntPtr events, out uint cookie); void Unadvise(uint cookie);
  void SetOptions(uint options); void GetOptions(out uint options);
  void SetDefaultFolder(IShellItem item); void SetFolder(IShellItem item); void GetFolder(out IShellItem item); void GetCurrentSelection(out IShellItem item);
  void SetFileName([MarshalAs(UnmanagedType.LPWStr)] string name); void GetFileName([MarshalAs(UnmanagedType.LPWStr)] out string name);
  void SetTitle([MarshalAs(UnmanagedType.LPWStr)] string title); void SetOkButtonLabel([MarshalAs(UnmanagedType.LPWStr)] string text); void SetFileNameLabel([MarshalAs(UnmanagedType.LPWStr)] string text);
  void GetResult(out IShellItem item);
}
[ComImport, Guid("43826D1E-E718-42EE-BC55-A1E261C37BFE"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
interface IShellItem {
  void BindToHandler(IntPtr ctx, ref Guid handler, ref Guid iid, out IntPtr result); void GetParent(out IShellItem parent);
  void GetDisplayName(uint form, [MarshalAs(UnmanagedType.LPWStr)] out string name);
}
public static class Picker {
  public static string Pick(IntPtr owner) {
    var dialog = (IFileDialog)new Dialog(); uint options;
    dialog.GetOptions(out options); dialog.SetOptions(options | 0x20 | 0x40);
    int code = dialog.Show(owner);
    if (code == unchecked((int)0x800704C7)) return null;
    Marshal.ThrowExceptionForHR(code);
    IShellItem item; string path; dialog.GetResult(out item); item.GetDisplayName(0x80058000, out path); return path;
  }
}
'@
$f=New-Object Windows.Forms.Form -Property @{TopMost=$true;Opacity=0;ShowInTaskbar=$false;StartPosition='CenterScreen';FormBorderStyle='None'}
$f.Show(); $f.Activate()
$p=[Picker]::Pick($f.Handle); $f.Close(); if ($p) { [Console]::Write($p) }`;

// 用 ItemUrl 不用 ItemPathDisplay：后者在中文系统上把 Users 显示成「用户」，打不开。
const FIND = `$c=New-Object Data.OleDb.OleDbConnection "Provider=Search.CollatorDSO;Extended Properties='Application=Windows'"; $c.Open()
$q=$c.CreateCommand(); $q.CommandText="SELECT System.ItemUrl FROM SYSTEMINDEX WHERE SCOPE='file:' AND System.ItemType='Directory' AND System.FileName='"+$stdin.Replace("'","''")+"'"
$r=$q.ExecuteReader(); while ($r.Read()) { $r.GetString(0) }`;

const LIMIT_MS = 5000;
const isDir = (path: string) => statSync(path, { throwIfNoEntry: false })?.isDirectory() === true;
const SKIP = /^(?:\.|\$|AppData$|node_modules$)/i;

/** 索引里没有（没开搜索服务、没索引到）就在家目录下往里翻三层。 */
async function look(name: string, until: number): Promise<string[]> {
  const found: string[] = [];
  let level = [homedir()];
  for (let depth = 0; depth < 3; depth++) {
    const next: string[] = [];
    for (const dir of level) {
      if (Date.now() > until) return found;
      const entries = await readdir(dir, { withFileTypes: true }).catch(() => []); // 没权限的目录跳过。
      for (const entry of entries) {
        if (!entry.isDirectory()) continue;
        if (entry.name.toLowerCase() === name.toLowerCase()) found.push(join(dir, entry.name));
        if (!SKIP.test(entry.name)) next.push(join(dir, entry.name));
      }
    }
    level = next;
  }
  return found;
}

export const windowsFolders: FolderPort = {
  async pick() { return (await powershell(PICK, { sta: true })) || null; },
  async find(name) {
    const until = Date.now() + LIMIT_MS;
    const said = await powershell(FIND, { input: name, timeoutMs: LIMIT_MS }).catch((error: unknown) => { console.error('[folders] Windows 搜索没查成：', (error as Error).message); return ''; });
    const found = said.split(/\r?\n/).filter(Boolean).map((url) => normalize(url.replace(/^file:/, ''))).filter(isDir);
    return found.length ? found : look(name, Math.max(until, Date.now() + 1000));
  },
};
