import type { FolderRef, InboundFile } from '@yuan/shared';
import { LocalImage, isImage } from './attach.tsx';
import { FileCards } from './file-card.tsx';
import { fileIcon, fileSize } from './format.ts';
import { Icon } from './icon.tsx';
import { lastPart } from './paths.ts';

type Read = (path: string, init?: RequestInit) => Promise<Response>;

/** 你发出去的文件，挂在那句话上面：图片是缩略图，别的是文件卡；点开进右栏预览。 */
export function SentFiles({ files, folders = [], read, openId, onOpen }: { files: InboundFile[]; folders?: FolderRef[]; read: Read; openId: string | null; onOpen: (id: string) => void }) {
  // 图和文件卡都由 FileCards 画（和元发的同一套），取不回来的图它自己退成文件卡。
  return <div className="msg-files">
    <FileCards files={files} read={read} openId={openId} onOpen={onOpen} />
    <FolderCards folders={folders} />
  </div>;
}

/** 还没落盘的那句：照本地文件画，落盘后由 SentFiles 接手。 */
export function LocalFiles({ files = [], folders = [] }: { files?: File[]; folders?: FolderRef[] }) {
  const images = files.filter(f => isImage(f.name));
  const rest = files.filter(f => !isImage(f.name));
  return <div className="msg-files">
    {images.length > 0 && <div className="msg-thumbs" data-many={images.length > 1 || undefined}>
      {images.map((f, i) => <span key={i} className="msg-thumb"><LocalImage file={f} /></span>)}
    </div>}
    <FolderCards folders={folders} />
    {rest.length > 0 && <div className="file-cards">
      {rest.map((f, i) => <div key={i} className="file-card" data-local>
        <div className="file-main">
          <span className="file-icon" aria-hidden="true"><Icon name={fileIcon(f.name)} /></span>
          <span className="file-meta"><span className="file-name">{f.name}</span><span className="file-size">{fileSize(f.size)}</span></span>
        </div>
      </div>)}
    </div>}
  </div>;
}

/** 指给元的本机文件夹：没上传，卡上只有名字和路径，点不开。 */
function FolderCards({ folders }: { folders: FolderRef[] }) {
  if (folders.length === 0) return null;
  return <div className="file-cards">
    {folders.map(f => <div key={f.path} className="file-card" data-kind="folder" title={f.path}>
      <div className="file-main">
        <span className="file-icon" aria-hidden="true"><Icon name="folder" /></span>
        <span className="file-meta"><span className="file-name">{lastPart(f.path)}</span><span className="file-size">{f.label}</span></span>
      </div>
    </div>)}
  </div>;
}
