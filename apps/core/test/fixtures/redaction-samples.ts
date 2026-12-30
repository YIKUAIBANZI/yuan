// 全部为刻意构造的假样本；验收脚本可直接复用。
export const secretSamples = [
  { kind: 'sk', value: 'sk-fake_ONLY_For_Test_0123456789' },
  { kind: 'sk', value: 'sk-proj-fake.test_ONLY-0123456789' },
  { kind: 'sk', value: 'sk-ws-fake.test_ONLY-9876543210' },
  // 拆开写：连着的 GitHub 会当成真密钥，不让推公开仓库。
  { kind: 'ark', value: `ark-${'0a1b2c3d-1111-4222-8333-0123456789ab-c0de1'}` },
  { kind: 'aws', value: 'AKIA00000000FAKETEST' },
  { kind: 'aws', value: 'AKIAFAKETEST12345678' },
  ...['ghp_', 'gho_', 'ghs_', 'ghu_', 'github_pat_'].flatMap(prefix => [
    { kind: 'github', value: `${prefix}fakeTEST01234567890123456789` },
    { kind: 'github', value: `${prefix}anotherFAKE98765432109876543210` },
  ]),
  ...['b', 'p', 'a', 's'].flatMap(kind => [
    { kind: 'slack', value: `xox${kind}-000000000000-111111111111-fakeTESTtoken` },
    { kind: 'slack', value: `xox${kind}-222222222222-anotherFAKEtoken` },
  ]),
  { kind: 'pem', value: '-----BEGIN PRIVATE KEY-----\nTHIS IS FAKE KEY MATERIAL\n-----END PRIVATE KEY-----' },
  { kind: 'pem', value: '-----BEGIN RSA PRIVATE KEY-----\nANOTHER FAKE KEY\n-----END RSA PRIVATE KEY-----' },
  { kind: 'pem', value: '-----BEGIN EC PRIVATE KEY-----\nNO END FAKE MATERIAL' },
  { kind: 'jwt', value: 'eyJfakeHeader.ONLYfakePayload123.fakeSignature123' },
  { kind: 'jwt', value: 'eyJanotherFAKE.payload_FAKE987.signature_FAKE987' },
  { kind: 'entropy', value: 'Ab3dEf7hJk9mNp2qRs5tUv8wXy0zC4gL' },
  { kind: 'entropy', value: 'Z9_yX8/wV7+uT6=sR5_qP4/nM3+kJ2=hG1' },
];

export const normalSamples = [
  '任务号 0a1b2c3d-1111-4222-8333-0123456789ab 和 ark-cli 都不是密钥',
  '帮我在 ~/code/daayyy 修登录 bug',
  'git 提交号 a40bce548d2c',
  '40 位 sha a40bce548d2c1234567890abcdef1234567890abcd',
  'sha256: abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789',
  '打开 https://example.com/docs?lang=zh&tab=memory',
  '链接 https://github.com/SOMEONEELSE/yuan/issues/123',
  'ULID 01JC2ABCDEF0123456789GHJKMN',
  '票号 tkt-01JC2ABCDEF0123456789GHJKMN',
  '事件 evt-mac-000123',
  'const count = items.length; console.log(count);',
  'function greet(name: string) { return `你好 ${name}`; }',
  'The quick brown fox jumps over the lazy dog.',
  '1234567890123456789012345678901234567890',
  '今天心情不错 🙂🚀，明天继续。',
  '请先写测试，再写实现。', '默认使用中文。', '这件事还没上线。', '只修后端，不动界面。',
  '周四下午两点有课。', '今天吃了一碗面。', '我不吃香菜。', '这个偏好需要保留条件。',
  '路径 /Users/test/code/yuan/apps/core', '运行 pnpm check', '日志里有 1007 个测试。',
  'git status --porcelain', 'git diff --stat', '不要推到远端。', '可以先做本地验证。',
  '我们先聊清楚方向。', '需要一个可操作的例子。', '晚上九点提醒我。', '2026-11-07T18:55:00+08:00',
  '这只是 proposed，不是 confirmed。', '保持原来的换行。', '记忆文件是 preferences.md。',
  '## 偏好\n- [stated] 默认中文', 'src:evt-mac-000001,evt-mac-000002',
  '0123456789abcdef0123456789ABCDEFab', 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaA1',
  'ABCDEFGHIJKLMNOPQRSTUVWXYZ1234567890', 'abcdefghijklmnopqrstuvwxyz1234567890',
  'package_name_with_underscores', 'items.map(item => item.name).join(", ")',
  '订单金额 123.45 元', '联系地址 user@example.com', '版本 v22.19.0',
  '待办：读源码、写测试、修复、验证。', 'Banz 说：保留手改。', '完成以后留一份简洁交接。',
];

// Claude 审 A 时找到的误伤边界：路径、kebab 长词、驼峰标识符、含 sk- 的普通词。
export const boundarySamples = [
  'risk-assessment-framework-version2 要更新',
  'task-01JC9XYZ-abcdefghijk-lmnop',
  'sk-learn-tutorial-for-beginners 教程',
  '路径 /Users/someone1/Desktop/yuan/apps/core/src/memory 下',
  '/var/folders/x7/k2n3wq5d1bz8gq0000gn/T/yuan-router-AbC123',
  'createMemoryAppForTestingPurposes2 是个函数',
  'useEffectHookWithDependencyArray2024Version',
];
