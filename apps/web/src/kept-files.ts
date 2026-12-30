// 附件内容太大，放 IndexedDB。一个键下面是一份 File[]，存进去就不改，要变就换个键。
let opened: Promise<IDBDatabase> | undefined;
const database = () => opened ??= new Promise<IDBDatabase>((resolve, reject) => {
  const request = indexedDB.open('yuan', 1);
  request.onupgradeneeded = () => { request.result.createObjectStore('files'); };
  request.onsuccess = () => resolve(request.result);
  request.onerror = () => reject(request.error);
});
/** 等整个事务落了盘才算完。 */
async function files<T>(mode: IDBTransactionMode, run: (store: IDBObjectStore) => () => T): Promise<T> {
  const tx = (await database()).transaction('files', mode);
  const result = run(tx.objectStore('files'));
  return new Promise((resolve, reject) => { tx.oncomplete = () => resolve(result()); tx.onabort = () => reject(tx.error); });
}

/** 存不下（配额、隐私模式）不影响发送，只是刷新后这份附件没了，到时会说缺了哪几个。 */
export const storeFiles = (key: string, list: File[]): Promise<boolean> =>
  files('readwrite', store => { store.put(list, key); return () => true; }).catch((e: unknown) => { console.warn('附件没存进浏览器', e); return false; });
export const dropFiles = (key: string): void =>
  void files('readwrite', store => { store.delete(key); return () => undefined; }).catch((e: unknown) => { console.warn('旧附件没删掉', e); });
/** 读这几份；读不到的不在里面。 */
export const loadFiles = (keys: string[]): Promise<Map<string, File[]>> => files('readonly', store => {
  const found = keys.map(key => [key, store.get(key) as IDBRequest<File[] | undefined>] as const);
  return () => new Map(found.flatMap(([key, { result }]) => result ? [[key, result] as const] : []));
}).catch((e: unknown) => { console.warn('附件没读回来', e); return new Map<string, File[]>(); });
/** 这个前缀下面的键。 */
export const fileKeys = (prefix: string): Promise<string[]> => files('readonly', store => {
  const keys = store.getAllKeys(IDBKeyRange.bound(prefix, `${prefix}\uffff`));
  return () => keys.result.map(String);
}).catch((e: unknown) => { console.warn('附件没读回来', e); return []; });
