import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { dump, load } from 'js-yaml';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ConfigError, configSchema, loadConfig } from '../src/config.ts';
import { resolveDataDir } from '../src/paths.ts';
import { testConfig } from './helpers.ts';

const templatePath = fileURLToPath(new URL('../../../config.example/yuan.yaml', import.meta.url));
let home: string;
let file: string;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'yuan-config-'));
  vi.stubEnv('HOME', home);
  file = join(home, 'yuan.yaml');
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(home, { recursive: true, force: true });
});

function validConfig() {
  return configSchema.parse(load(readFileSync(templatePath, 'utf8')));
}

function expectInvalid(value: unknown, field: string) {
  writeFileSync(file, dump(value));
  expect(() => loadConfig(file)).toThrow(ConfigError);
  try {
    loadConfig(file);
  } catch (error) {
    expect(String(error)).toContain(file);
    expect(String(error)).toContain(field);
  }
}

describe('config', () => {
  it('测试夹具显式保存上海时区，不继承系统时区', () => {
    const dataDir = join(home, 'data');
    const config = testConfig(dataDir, 'http://127.0.0.1:9');
    expect(config.timezone).toBe('Asia/Shanghai');
    expect(loadConfig(join(dataDir, 'config/yuan.yaml')).timezone).toBe('Asia/Shanghai');
  });
  it('旧配置里的 idle_note_min 照常加载', () => {
    const old = validConfig() as { memory: Record<string, unknown> }; old.memory.idle_note_min = 10;
    writeFileSync(file, dump(old));
    expect(loadConfig(file).memory.consolidate_idle_min).toBe(30);
  });
  it('模板通过校验，保留指定默认值，模型三档全为 null', () => {
    const config = loadConfig(templatePath);
    expect(config).toEqual({
      agent: { name: '元', device_id: 'mac' },
      hands: { write: [], read: [] },
      search: {
        brave: { base_url: 'https://api.search.brave.com', key: { source: 'keychain', service: 'yuan', account: 'brave-key' } },
        tavily: { base_url: 'https://api.tavily.com', key: { source: 'keychain', service: 'yuan', account: 'tavily-key' } },
        deepseek: { base_url: 'https://api.deepseek.com', key: { source: 'keychain', service: 'yuan', account: 'deepseek' } },
      },
      providers: {},
      proxy: null,
      models: { router: null, fallback: null, consolidate: null },
      report: { default_mode: 'phase', digest_every_min: 15 },
      memory: { consolidate_idle_min: 30, consolidate_daily_max: 1 },
      model_rules: { fallback_other_vendor: true },
      http: { bind: '127.0.0.1', port: 7788 },
      timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    });
  });

  it('接受 env / keychain 声明和 provider 引用，不读取密钥值', () => {
    const config = validConfig();
    config.providers['my-gateway'] = {
      base_url: 'https://example.invalid/v1', api: 'openai-completions',
      key: { source: 'env', name: 'YUAN_MY_GATEWAY_KEY' },
    };
    config.providers['other-gateway'] = {
      base_url: 'https://example.invalid/v1', api: 'anthropic-messages',
      key: { source: 'keychain', service: 'yuan', account: 'other-gateway' },
    };
    config.models.router = { provider: 'my-gateway', model: 'example-model' };
    writeFileSync(file, dump(config));
    expect(loadConfig(file)).toEqual(config);
  });

  it('拒绝不带 YUAN_ 的 env 名，错误指出具体字段', () => {
    expectInvalid({ ...validConfig(), providers: { gateway: {
      base_url: 'https://example.invalid/v1', api: 'openai-completions',
      key: { source: 'env', name: 'GATEWAY_KEY' },
    } } }, 'providers.gateway.key.name');
  });

  it('旧配置里的 consolidate_cron 和上下文预算四个键仍能加载，新字段取默认值', () => {
    const config = validConfig() as Record<string, unknown> & { memory: Record<string, unknown> };
    delete config.memory.consolidate_idle_min; delete config.memory.consolidate_daily_max;
    delete config.model_rules;
    Object.assign(config.memory, { consolidate_cron: '0 3 * * *', recent_raw_messages: 20, context_budget_tokens: 32000,
      injection_budget_tokens: 40000, injection_split: { longterm: 0.7, thread: 0.5 } });
    writeFileSync(file, dump(config));
    const loaded = loadConfig(file);
    expect(loaded.memory).toMatchObject({ consolidate_idle_min: 30, consolidate_daily_max: 1 });
    expect(loaded.model_rules.fallback_other_vendor).toBe(true);
  });

  describe('D65：备用档必须换厂商', () => {
    const gw = (base_url: string, account: string) => ({ base_url, api: 'openai-completions' as const, key: { source: 'keychain' as const, service: 'yuan', account } });
    it.each([
      ['同一 provider', { a: gw('https://api.deepseek.com', 'a') }, 'a', 'a'],
      ['不同名但同一主机', { a: gw('https://api.deepseek.com', 'a'), b: gw('https://API.deepseek.com/v1', 'b') }, 'a', 'b'],
    ])('%s 拒绝', (_name, providers, router, fallback) => {
      const config = validConfig();
      config.providers = providers;
      config.models.router = { provider: router, model: 'm' };
      config.models.fallback = { provider: fallback, model: 'm2' };
      expectInvalid(config, 'models.fallback.provider');
    });
    it('不同厂商通过；关掉规则后同厂商也通过', () => {
      const config = validConfig();
      config.providers = { a: gw('https://api.deepseek.com', 'a'), b: gw('https://dashscope.aliyuncs.com/compatible-mode/v1', 'b') };
      config.models.router = { provider: 'a', model: 'm' };
      config.models.fallback = { provider: 'b', model: 'm2' };
      writeFileSync(file, dump(config));
      expect(loadConfig(file).models.fallback?.provider).toBe('b');
      config.models.fallback = { provider: 'a', model: 'm2' };
      config.model_rules.fallback_other_vendor = false;
      writeFileSync(file, dump(config));
      expect(loadConfig(file).models.fallback?.provider).toBe('a');
    });
  });

  it.each(['router', 'fallback', 'consolidate'] as const)('拒绝 %s 引用不存在的 provider', (tier) => {
    const config = validConfig();
    config.models[tier] = { provider: 'missing', model: 'example-model' };
    expectInvalid(config, `models.${tier}.provider`);
  });

  it.each([
    ['data_dir', (c: ReturnType<typeof validConfig>) => ({ ...c, data_dir: '/tmp/ignored' })],
    ['api_key', (c: ReturnType<typeof validConfig>) => ({ ...c, api_key: 'forbidden' })],
    ['agent.api_key', (c: ReturnType<typeof validConfig>) => ({ ...c, agent: { ...c.agent, api_key: 'forbidden' } })],
    ['models.router.api_key', (c: ReturnType<typeof validConfig>) => ({ ...c, models: {
      ...c.models, router: { provider: 'missing', model: 'example-model', api_key: 'forbidden' },
    } })],
    ['providers.gateway.key.api_key', (c: ReturnType<typeof validConfig>) => ({ ...c, providers: { gateway: {
      base_url: 'https://example.invalid', api: 'openai-completions',
      key: { source: 'env', name: 'YUAN_KEY', api_key: 'forbidden' },
    } } })],
  ] as const)('拒绝未知字段 %s', (field, mutate) => {
    expectInvalid(mutate(validConfig()), field);
  });

  it.each([
    ['base_url', { base_url: 'not-url', api: 'openai-completions', key: { source: 'env', name: 'YUAN_KEY' } }],
    ['api', { base_url: 'https://example.invalid', api: 'unknown', key: { source: 'env', name: 'YUAN_KEY' } }],
    ['key.service', { base_url: 'https://example.invalid', api: 'openai-completions', key: { source: 'keychain', service: '', account: 'a' } }],
    ['key.account', { base_url: 'https://example.invalid', api: 'openai-completions', key: { source: 'keychain', service: 'yuan', account: '' } }],
  ])('拒绝非法 provider 字段 %s', (field, provider) => {
    expectInvalid({ ...validConfig(), providers: { gateway: provider } }, `providers.gateway.${field}`);
  });

  it('拒绝非法汇报模式、整数范围和空白身份', () => {
    expectInvalid({ ...validConfig(), report: { default_mode: 'unknown', digest_every_min: 15 } }, 'report.default_mode');
    expectInvalid({ ...validConfig(), http: { bind: '127.0.0.1', port: 65536 } }, 'http.port');
    expectInvalid({ ...validConfig(), agent: { name: ' ', device_id: 'mac' } }, 'agent.name');
  });

  it.each([
    ['', '空'], ['# 只有注释\n', '空'], ['---\n', '空'], ['agent: [\n', 'YAML 语法错误'],
    ['---\n{}\n---\n{}\n', '只允许一份配置文档'],
  ])('清楚说明空文件或 YAML 语法错误 %j', (content, message) => {
    writeFileSync(file, content);
    expect(() => loadConfig(file)).toThrow(ConfigError);
    expect(() => loadConfig(file)).toThrow(file);
    expect(() => loadConfig(file)).toThrow(message);
  });

  it('文件不存在时给出中文说明及文件路径', () => {
    expect(() => loadConfig(file)).toThrow(ConfigError);
    expect(() => loadConfig(file)).toThrow('不存在');
    expect(() => loadConfig(file)).toThrow(file);
  });
});

describe('resolveDataDir', () => {
  it('优先级为 flag > YUAN_DATA_DIR > HOME/yuan-data', () => {
    expect(resolveDataDir({ flag: join(home, 'flag'), env: { YUAN_DATA_DIR: join(home, 'env') }, home })).toBe(join(home, 'flag'));
    expect(resolveDataDir({ env: { YUAN_DATA_DIR: join(home, 'env') }, home })).toBe(join(home, 'env'));
    expect(resolveDataDir({ env: {}, home })).toBe(join(home, 'yuan-data'));
    expect(resolveDataDir({ env: { YUAN_DATA_DIR: '' }, home })).toBe(join(home, 'yuan-data'));
  });

  it('展开开头 ~/ 并将相对路径变成绝对路径，不修改传入环境', () => {
    const env = { YUAN_DATA_DIR: '~/中文 空格' };
    expect(resolveDataDir({ env, home })).toBe(join(home, '中文 空格'));
    expect(resolveDataDir({ flag: '~/flag', env, home })).toBe(join(home, 'flag'));
    expect(resolveDataDir({ flag: './relative', env, home })).toBe(resolve('relative'));
    expect(resolveDataDir({ env: { YUAN_DATA_DIR: './env-relative' }, home })).toBe(resolve('env-relative'));
    expect(env.YUAN_DATA_DIR).toBe('~/中文 空格');
  });
});

it('M1 接受 thinking 三档，拒绝非法值', () => {
  const config = validConfig();
  config.providers.local = { base_url: 'http://127.0.0.1', api: 'openai-completions', key: { source: 'env', name: 'YUAN_KEY' } };
  for (const thinking of ['off', 'low', 'high']) {
    expect(configSchema.safeParse({ ...config, models: { ...config.models, router: { provider: 'local', model: 'm', thinking } } }).success).toBe(true);
  }
  expectInvalid({ ...config, models: { ...config.models, router: { provider: 'local', model: 'm', thinking: 'medium' } } }, 'thinking');
});
