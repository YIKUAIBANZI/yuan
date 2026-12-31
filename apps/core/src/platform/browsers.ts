/** 认得的 Chromium 系浏览器：编号和叫法两个系统共用，设置里存的 Profile 编号靠它认。bundle 是 Mac 上取图标用的。 */
export const BROWSERS: Record<string, { label: string; bundle: string }> = {
  chrome: { label: 'Chrome', bundle: 'com.google.Chrome' },
  'chrome-beta': { label: 'Chrome Beta', bundle: 'com.google.Chrome.beta' },
  'chrome-canary': { label: 'Chrome Canary', bundle: 'com.google.Chrome.canary' },
  edge: { label: 'Edge', bundle: 'com.microsoft.edgemac' },
  brave: { label: 'Brave', bundle: 'com.brave.Browser' },
  arc: { label: 'Arc', bundle: 'company.thebrowser.Browser' },
  vivaldi: { label: 'Vivaldi', bundle: 'com.vivaldi.Vivaldi' },
  chromium: { label: 'Chromium', bundle: 'org.chromium.Chromium' },
};
export const browser = (id: string) => BROWSERS[id] as { label: string; bundle: string };
