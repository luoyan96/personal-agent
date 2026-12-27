import { isAbsolute, resolve } from 'node:path'

export function readConfig(env: NodeJS.ProcessEnv = process.env) {
  const mode = env.NODE_ENV ?? 'development'
  if (!['development', 'test', 'production'].includes(mode)) throw new Error('Invalid NODE_ENV')
  // All identities require a real password-backed session, including development.
  if (env.DEV_AUTH_MEMBER || env.FIXTURE_MODE || env.AUTH_BYPASS) throw new Error('Authentication bypass and fixture mode are unsupported')
  if (mode === 'production' && (!env.DATABASE_PATH || !env.BLOB_ROOT)) throw new Error('Production requires DATABASE_PATH and BLOB_ROOT')
  const databasePath = resolve(env.DATABASE_PATH ?? '.runtime/platform.sqlite')
  const blobRoot = resolve(env.BLOB_ROOT ?? '.runtime/blobs')
  if (mode === 'production' && (!isAbsolute(env.DATABASE_PATH!) || !isAbsolute(env.BLOB_ROOT!))) throw new Error('Production data paths must be absolute')
  const port = Number(env.PORT ?? 3100)
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error('Invalid PORT')
  const chatWorkerConcurrency = Number(env.CHAT_WORKER_CONCURRENCY ?? 2)
  if (!Number.isInteger(chatWorkerConcurrency) || chatWorkerConcurrency < 1 || chatWorkerConcurrency > 8)
    throw new Error('CHAT_WORKER_CONCURRENCY must be an integer from 1 to 8')
  const origin = env.APP_ORIGIN ?? `http://127.0.0.1:${port}`
  if (new URL(origin).origin !== origin || !['http:', 'https:'].includes(new URL(origin).protocol)) throw new Error('APP_ORIGIN must be an exact HTTP origin')
  if (mode === 'production' && (!env.APP_ORIGIN || !origin.startsWith('https://'))) throw new Error('Production requires HTTPS APP_ORIGIN')
  const credentialKeyFile = env.LAB_CREDENTIAL_KEY_FILE ?? null
  if (credentialKeyFile && !isAbsolute(credentialKeyFile)) throw new Error('LAB_CREDENTIAL_KEY_FILE must be absolute')
  const address=(name:string,protocols:string[],publicEndpoint=true)=>{const value=env[name]??null;if(value){const parsed=new URL(value);if(!protocols.includes(parsed.protocol)||parsed.username||parsed.password||parsed.search||parsed.hash)throw new Error(`Invalid ${name}`);if(publicEndpoint&&mode==='production'&&!['https:','wss:'].includes(parsed.protocol))throw new Error(`Production requires secure ${name}`)}return value?.replace(/\/$/,'')??null}
  const secretPath=(name:string)=>{const value=env[name]??null;if(value&&!isAbsolute(value))throw new Error(`${name} must be absolute`);return value}
  const openIm={apiURL:address('OPENIM_API_URL',['http:','https:'],false),publicApiURL:address('OPENIM_PUBLIC_API_URL',['http:','https:']),publicWsURL:address('OPENIM_PUBLIC_WS_URL',['ws:','wss:']),adminID:env.OPENIM_ADMIN_ID??'imAdmin',secretFile:secretPath('OPENIM_SECRET_FILE'),callbackKeyFile:secretPath('OPENIM_CALLBACK_KEY_FILE'),policyEnforced:env.OPENIM_POLICY_ENFORCED==='1'}
  const communitySync={enabled:env.GITHUB_CATALOG_SYNC==='1',tokenFile:secretPath('GITHUB_CATALOG_TOKEN_FILE')}
  const androidFcmCredentialsFile = secretPath('ANDROID_FCM_CREDENTIALS_FILE')
  const androidJPushCredentialsFile = secretPath('ANDROID_JPUSH_CREDENTIALS_FILE')
  const feishu={appId:env.FEISHU_APP_ID??null,secretFile:secretPath('FEISHU_APP_SECRET_FILE')}
  if(feishu.appId&&!/^cli_[A-Za-z0-9]{4,100}$/.test(feishu.appId))throw new Error('Invalid FEISHU_APP_ID')
  // 规则注入默认在开发与生产开启；测试环境默认关闭，避免改动既有预算断言的基准。
  // 需要覆盖注入路径的用例显式传 CONSTITUTION_RULES=1。
  return { feishu, communitySync, aiEnabled: env.B3_AI_ENABLED === '1', model: env.DEEPSEEK_MODEL ?? 'deepseek-flash', constitutionRules: env.CONSTITUTION_RULES === '1' || (env.CONSTITUTION_RULES !== '0' && mode !== 'test'), credentialKeyFile, mode, databasePath, blobRoot, host: env.HOST ?? '127.0.0.1', port, origin, openIm, androidFcmCredentialsFile, androidJPushCredentialsFile, chatWorkerConcurrency }
}
export type Config = ReturnType<typeof readConfig>
